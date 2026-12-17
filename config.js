/* Configuración opcional de conexión.
 *
 * Los móviles se conectan directamente entre ellos. Si uno va con datos móviles y otro con wifi,
 * a veces necesitan un "servidor de enlace" (TURN) que pase los datos de uno a otro.
 * El juego ya usa uno gratuito y público, pero puede ir saturado.
 *
 * Para tener uno propio y fiable (gratis hasta cierto uso):
 *   1. Crea una cuenta en https://www.metered.ca/tools/openrelay/
 *   2. Copia las "TURN credentials" que te da (urls, username y credential)
 *   3. Pégalas abajo, dentro de los corchetes, y vuelve a subir este archivo.
 *
 * Ejemplo:
 * window.CAMSHOOTER_TURN = [
 *   { urls: 'turn:global.relay.metered.ca:80', username: 'TU_USUARIO', credential: 'TU_CLAVE' },
 *   { urls: 'turn:global.relay.metered.ca:443?transport=tcp', username: 'TU_USUARIO', credential: 'TU_CLAVE' },
 * ];
 */
window.CAMSHOOTER_TURN = [];
