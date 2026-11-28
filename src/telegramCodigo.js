// Sends the sign-in code to the person's private chat with the bot, through the Bot API with the bot's own
// token. Only getUpdates is tied to one process, so the web app can send while the bot keeps polling.
// The chat must exist: the person has to have opened the bot and pressed Start at least once.

const TIMEOUT_MS = 10_000;

export function crearEnviadorTelegram({ token = process.env.TELEGRAM_BOT_TOKEN, fetchImpl = fetch } = {}) {
  const limpio = String(token || '').trim();
  if (!limpio) return null;
  const url = `https://api.telegram.org/bot${limpio}/sendMessage`;
  return async (chatId, { codigo, minutos, ip } = {}) => {
    const texto = [
      `Tu código para iniciar sesión en CRUDUDAI es: <code>${codigo}</code>`,
      `Vence en ${minutos} minutos y sirve una sola vez.`,
      ip ? `Solicitado desde la IP ${ip}.` : null,
      'Si no fuiste tú, no lo compartas y cambia tu contraseña.',
    ].filter(Boolean).join('\n\n');
    try {
      const respuesta = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: String(chatId), text: texto, parse_mode: 'HTML', protect_content: true }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const cuerpo = await respuesta.json().catch(() => null);
      if (!respuesta.ok || !cuerpo?.ok) {
        // The description says why (blocked bot, chat not found); the token never goes to the log.
        console.error(`Telegram no entregó el código: ${respuesta.status} ${cuerpo?.description || ''}`.trim());
        return { sent: false };
      }
      return { sent: true };
    } catch (error) {
      console.error(`Telegram no entregó el código: ${error.name}`);
      return { sent: false };
    }
  };
}
