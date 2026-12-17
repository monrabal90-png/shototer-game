/* Configuración opcional de conexión.
 *
 * Los móviles se comunican a través de un servidor de mensajes público y gratuito (no hace falta cuenta).
 * Se prueban en este orden hasta que uno funcione: Eclipse, HiveMQ, EMQX y Mosquitto.
 * Los mensajes van cifrados con el código de la partida.
 *
 * Si algún día quieres usar tu propio servidor MQTT (por ejemplo uno gratuito de HiveMQ Cloud),
 * pon aquí su dirección wss://. Todos los jugadores usan la misma web, así que todos usarán el mismo.
 *
 * Ejemplo:
 * window.CAMSHOOTER_BROKERS = ['wss://mi-servidor.example.com:8884/mqtt'];
 */
window.CAMSHOOTER_BROKERS = window.CAMSHOOTER_BROKERS || [];
