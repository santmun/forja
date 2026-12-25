// Apaga las instancias de Miniflare que cada prueba levantó.
//
// Cada `createTestMiniflare()` arranca un proceso workerd. Casi todos los archivos
// la llaman en su `beforeEach` y ninguno la apagaba: una corrida completa dejaba
// cientos de procesos vivos, el fork de Vitest se quedaba sin puertos y moría con
// "Worker exited unexpectedly" sin que ninguna prueba hubiera fallado.
//
// Vive en `setupFiles` para no tener que tocar cada archivo de prueba.
import { afterAll, afterEach, beforeEach } from "vitest";
import { apagarDesde, instanciasVivas } from "./miniflareSetup";

let marca = 0;

// Este beforeEach corre ANTES que el del archivo: lo que se cree después de la
// marca es de esta prueba; lo anterior (un `beforeAll`) sigue vivo hasta el final.
beforeEach(() => {
  marca = instanciasVivas();
});
afterEach(() => apagarDesde(marca));
afterAll(() => apagarDesde(0));
