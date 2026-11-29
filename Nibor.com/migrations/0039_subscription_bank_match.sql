-- Migration number: 0039 	 2026-11-29
-- Evita duplicar gastos fijos cuando el cobro real llega por mensaje del banco.
--
-- subscriptions.palabras_clave: textos (separados por coma) que aparecen en el
--   mensaje del banco de ese fijo, p. ej. 'ANTHROPIC' para Claude o 'ENEL' para
--   la luz. Junto con el monto sirven para reconocer el cobro real.
-- movements.es_estimado: 1 = movimiento creado por "aplicar fijos" / cierre de
--   mes con el monto estimado. Cuando llega el cobro real (mensaje) del mismo
--   fijo en el mismo mes, el estimado se borra: manda el mensaje.

ALTER TABLE subscriptions ADD COLUMN palabras_clave TEXT;
ALTER TABLE movements ADD COLUMN es_estimado INTEGER NOT NULL DEFAULT 0;

-- Estimados ya existentes: los creó prepareApplySubscriptionsStatement, cuya
-- descripción es exactamente el nombre del fijo o "nombre (xx USD @ tasa)".
UPDATE movements
SET es_estimado = 1
WHERE subscription_id IS NOT NULL
  AND external_source IS NULL
  AND card_id IS NULL
  AND EXISTS (
    SELECT 1 FROM subscriptions s
    WHERE s.id = movements.subscription_id
      AND (movements.descripcion = s.nombre OR movements.descripcion LIKE s.nombre || ' (%USD @%')
  );

-- Palabras iniciales según los mensajes reales ya recibidos.
UPDATE subscriptions SET palabras_clave = 'ANTHROPIC' WHERE nombre = 'Claude' AND palabras_clave IS NULL;
UPDATE subscriptions SET palabras_clave = 'OPENAI, CHATGPT' WHERE nombre = 'Chat Gpt' AND palabras_clave IS NULL;
UPDATE subscriptions SET palabras_clave = 'YOUTUBE' WHERE nombre = 'Youtube Premium' AND palabras_clave IS NULL;
UPDATE subscriptions SET palabras_clave = 'GOOGLE' WHERE nombre = 'Google One' AND palabras_clave IS NULL;
UPDATE subscriptions SET palabras_clave = 'COMCEL, CLARO' WHERE nombre IN ('Claro Celular', 'Claro Hogar') AND palabras_clave IS NULL;
UPDATE subscriptions SET palabras_clave = 'ENEL, CODENSA' WHERE nombre = 'Recibo Luz' AND palabras_clave IS NULL;
UPDATE subscriptions SET palabras_clave = '@bflm414226' WHERE nombre = 'Arriendo' AND palabras_clave IS NULL;
