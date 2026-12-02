import logging
import os
import time
from pathlib import Path

from .api import (create_client, maigret_report, maigret_status, rejected_reason, search_api, spiderfoot_csv,
                  spiderfoot_status, start_maigret, start_spiderfoot)
from .line_results import send_line_results
from .errors import api_error_details
from .command_aliases import line_alias_handler
from .core import PAGE_SIZE, can_query, format_row, query_for
from .coverage import coverage_parameters, coverage_image, send_coverage, send_photos, coverage_geocoding
from .maigret import MODES as MAIGRET_MODES, follow_search, maigret_arguments
from .spiderfoot import MODES as SPIDERFOOT_MODES, follow_spiderfoot, spiderfoot_arguments
from .triangulacion import command_text, format_summary, parse_antennas, triangulate
from .prompts import BUTTONS, CANCEL, COVERAGE_STEPS, SINGLE_VALUE, Prompts

MAX_ACTIVE_MAIGRET_PER_USER = 2
MAX_ACTIVE_SPIDERFOOT_PER_USER = 2

HELP = ('Consultas disponibles:\n'
        'Toca un comando del menú sin escribir datos y el bot te pregunta lo que necesita, paso a paso. '
        '/cancelar sale de la pregunta.\n'
        '/cobertura 29.0729 -110.9559 — solo antena, sin azimut\n'
        '/cobertura 29°4\'19.2"N, 110°57\'21.6"W 50 — también acepta DMS\n'
        'Azimut y alcance opcionales. Usa --alcance 1000 para indicar solo el alcance.\n'
        '/cobertura 29.0729 -110.9559 50 — imagen de antena, alcance 500 m\n'
        '/cobertura 29.0729 -110.9559 50 1000 — alcance opcional en metros\n'
        '/cobertura 29.0729 -110.9559 360 1000 — cobertura circular sin dirección, radio de 1000 m\n'
        '/linea 6621234567 — todas las coincidencias de la línea o contacto\n'
        '/línea 6621234567 — también acepta el comando con tilde\n'
        '/imei 123456789012345 — IMEI registrado\n'
        '/antena Hermosillo — dirección o lugar en ubicaciones\n'
        '/antena 29.072,-110.956 — coordenadas exactas\n'
        '/antena 29.072 -110.956 — decimal separado por espacio\n'
        '/antena 29°4\u002719.2\u0022N, 110°57\u002721.6\u0022W — coordenadas DMS\n'
        'En IMEI y antenas, para más resultados añade: --pagina 2\n'
        '/maigret guero_hmo — buscar un nombre de usuario en 100 sitios públicos\n'
        '/maigret guero_hmo --normal — buscar en 500 sitios (tarda más)\n'
        '/spiderfoot ejemplo.com — OSINT con SpiderFoot: dominio, IP, red, ASN, correo, +52 teléfono, @usuario, nombre o bitcoin\n'
        '/spiderfoot usuario juan.perez — indicar el tipo; --normal busca hasta 1 hora\n'
        '/triangulacion — zona probable entre 2 y 10 antenas, una por línea: latitud, longitud, azimut, alcance, apertura\n'
        '/miid — ver tu ID de Telegram')
logger = logging.getLogger(__name__)


def main():
    from dotenv import load_dotenv
    from telegram import BotCommand, ForceReply, InlineKeyboardButton, InlineKeyboardMarkup, LinkPreviewOptions
    from telegram.error import BadRequest
    from telegram.ext import Application, CallbackQueryHandler, CommandHandler, MessageHandler, filters
    from telegram.request import HTTPXRequest

    load_dotenv(Path(__file__).resolve().parents[1] / '.env')
    token = os.getenv('TELEGRAM_BOT_TOKEN', '').strip()
    if not token:
        raise SystemExit('Configura TELEGRAM_BOT_TOKEN en .env antes de iniciar el bot.')
    logging.basicConfig(level=logging.WARNING, format='%(levelname)s %(name)s: %(message)s')
    last_query = {}
    try:
        api_client = create_client()
    except (ValueError, OSError) as error:
        raise SystemExit('Revisa la URL, el token y el certificado de la API del bot.') from None

    async def authorized(update):
        if not update.effective_message or not update.effective_chat or not update.effective_user:
            return False
        if update.effective_chat.type != 'private':
            await update.effective_message.reply_text('Utiliza el bot en un chat privado.')
            return False
        if not can_query(update.effective_chat.type, update.effective_user.id, None):
            await update.effective_message.reply_text('No tienes autorización para consultar. Solicita acceso al administrador.')
            return False
        return True

    async def help_command(update, context):
        if await authorized(update):
            await update.effective_message.reply_text(HELP)

    async def my_id(update, context):
        if update.effective_chat and update.effective_chat.type == 'private' and update.effective_user and update.effective_message:
            await update.effective_message.reply_text(f'Tu ID de Telegram: {update.effective_user.id}')

    prompts = Prompts()

    async def ask(update, command, step):
        message = update.effective_message
        if command != 'cobertura':
            question, placeholder, _ = SINGLE_VALUE[command]
            await message.reply_text(question + '\nEscribe /cancelar para salir.',
                                     reply_markup=ForceReply(input_field_placeholder=placeholder))
            return
        question, placeholder = COVERAGE_STEPS[step]
        buttons = [[InlineKeyboardButton(label, callback_data=data)]
                   for data, (button_step, _, label) in BUTTONS.items() if button_step == step]
        if buttons:
            buttons.append([InlineKeyboardButton('Cancelar', callback_data=CANCEL)])
            await message.reply_text(question, reply_markup=InlineKeyboardMarkup(buttons))
        else:
            await message.reply_text(question + '\nEscribe /cancelar para salir.',
                                     reply_markup=ForceReply(input_field_placeholder=placeholder))

    async def start_prompt(update, command):
        await ask(update, command, prompts.start(update.effective_user.id, command))

    async def answer_prompt(update, context, text):
        try:
            result = prompts.answer(update.effective_user.id, text)
        except ValueError as error:
            await update.effective_message.reply_text(f'{error}\nInténtalo de nuevo o escribe /cancelar.')
            return
        if result is None:
            return
        if result[0] == 'ask':
            await ask(update, 'cobertura', result[1])
        elif result[0] == 'coverage':
            await generate_coverage(update, result[1])
        else:
            await handlers[result[1]](update, context, result[2])

    async def prompt_reply(update, context):
        if not update.effective_user or prompts.get(update.effective_user.id) is None or not await authorized(update):
            return
        await answer_prompt(update, context, update.effective_message.text)

    async def prompt_button(update, context):
        query = update.callback_query
        await query.answer()
        if not await authorized(update):
            return
        user_id = update.effective_user.id
        state = prompts.get(user_id)
        chosen = BUTTONS.get(query.data)
        active = state is not None and (query.data == CANCEL or (chosen is not None and state['step'] == chosen[0]))
        label = 'Cancelado' if query.data == CANCEL else chosen[2] if chosen else ''
        try:
            # Drop the buttons so an old question cannot be answered twice.
            await query.edit_message_text(f'{query.message.text}\n→ {label}' if active else query.message.text)
        except BadRequest:
            pass
        if not active:
            await update.effective_message.reply_text('Esa pregunta ya no está activa. Vuelve a elegir el comando del menú.')
        elif query.data == CANCEL:
            prompts.clear(user_id)
        else:
            await answer_prompt(update, context, chosen[1])

    async def cancel_command(update, context):
        if await authorized(update):
            cancelled = prompts.clear(update.effective_user.id)
            await update.effective_message.reply_text('Pregunta cancelada.' if cancelled else 'No hay ninguna pregunta pendiente.')

    async def drop_prompt(update, context):
        # Any other command replaces the question that was waiting for an answer.
        if update.effective_user:
            prompts.clear(update.effective_user.id)

    def search_handler(command):
        async def search(update, context, args=None):
            if not await authorized(update):
                return
            args = context.args if args is None else args
            if not args:
                await start_prompt(update, command)
                return
            user_id = update.effective_user.id
            now = time.monotonic()
            if now - last_query.get(user_id, float('-inf')) < 2:
                await update.effective_message.reply_text('Espera dos segundos entre consultas.')
                return
            try:
                term, page = query_for(command, args)
                if command == 'linea':
                    page = 1
            except ValueError as error:
                await update.effective_message.reply_text(str(error))
                return
            last_query[user_id] = now
            try:
                data = await search_api(api_client, command, term, page, user_id)
                rows = data['rows']
            except Exception as error:
                code, message = api_error_details(error)
                logger.error('Consulta fallida: comando=%s usuario=%s codigo=%s', command, user_id, code)
                await update.effective_message.reply_text(message)
                return
            if command == 'linea':
                await send_line_results(update.effective_message, rows)
                return
            if not rows:
                await update.effective_message.reply_text('No hay coincidencias en esta página.')
                return
            for row in rows[:PAGE_SIZE]:
                await update.effective_message.reply_text(format_row(command, row), protect_content=True)
            if data['has_more']:
                await update.effective_message.reply_text(f'Siguiente página: /{command} {term} --pagina {page + 1}')
        return search

    async def coverage_command(update, context):
        if not await authorized(update):
            return
        if not context.args:
            await start_prompt(update, 'cobertura')
            return
        try:
            parameters = coverage_parameters(context.args)
        except ValueError as error:
            await update.effective_message.reply_text(str(error))
            return
        await generate_coverage(update, parameters)

    async def generate_coverage(update, parameters):
        user_id = update.effective_user.id
        now = time.monotonic()
        if now - last_query.get(user_id, float('-inf')) < 2:
            await update.effective_message.reply_text('Espera dos segundos entre consultas.')
            return
        last_query[user_id] = now
        await update.effective_message.reply_text('Generando mapa de cobertura…')
        stage = 'consulta_antena'
        try:
            term = f"{parameters['lat']} {parameters['lng']}"
            data = await search_api(api_client, 'antena', term, 1, user_id)
            has_more = data['has_more']
            if not data['rows']:
                stage = 'geocoding_ubicacion'
                await update.effective_message.reply_text('Antena no registrada, Realizando geocoding, espere un momento…')
                try:
                    data = await coverage_geocoding(api_client, parameters, user_id)
                except Exception as error:
                    code, _ = api_error_details(error)
                    logger.error('Geocoding fallido: usuario=%s codigo=%s', user_id, code)
                    reason = rejected_reason(error)
                    await update.effective_message.reply_text(
                        f'{reason} Se generará el mapa con las coordenadas indicadas.' if reason
                        else 'No fue posible obtener o guardar la dirección en Geocoding. Se generará el mapa con las coordenadas indicadas.')
                    data = {'rows': [], 'status': 'ERROR'}
            stage = 'envio_datos_telegram'
            for row in data['rows']:
                await update.effective_message.reply_text(format_row('antena', row), protect_content=False)
            if not data['rows'] and data.get('status') != 'ERROR':
                await update.effective_message.reply_text('Geocoding no encontró una dirección para esas coordenadas. Se generará el mapa con la ubicación indicada.')
            if has_more:
                await update.effective_message.reply_text(f'Más registros: /antena {term} --pagina 2')
            stage = 'descarga_imagen_node'
            image = await coverage_image(api_client, parameters, user_id)
            # The city map only adds context: without it the detailed map is still sent.
            try:
                city = await coverage_image(api_client, parameters, user_id, view='ciudad')
            except Exception as error:
                logger.error('Mapa de ciudad fallido: usuario=%s codigo=%s', user_id, api_error_details(error)[0])
                city = None
            stage = 'envio_imagen_telegram'
            await send_coverage(update.effective_message, image, parameters, city)
        except Exception as error:
            code, message = api_error_details(error)
            logger.error('Mapa fallido: usuario=%s etapa=%s codigo=%s', user_id, stage, code)
            await update.effective_message.reply_text(message)

    async def triangulation_command(update, context, args=None):
        if not await authorized(update):
            return
        # The antennas come one per line, so the text is read whole instead of context.args.
        text = args if isinstance(args, str) else command_text(update.effective_message.text)
        if not text.strip():
            await start_prompt(update, 'triangulacion')
            return
        try:
            antennas = parse_antennas(text)
        except ValueError as error:
            await update.effective_message.reply_text(str(error))
            return
        user_id = update.effective_user.id
        now = time.monotonic()
        if now - last_query.get(user_id, float('-inf')) < 2:
            await update.effective_message.reply_text('Espera dos segundos entre consultas.')
            return
        last_query[user_id] = now
        await update.effective_message.reply_text(f'Calculando la triangulación de {len(antennas)} antenas…')
        try:
            data, image, city = await triangulate(api_client, antennas, user_id)
        except Exception as error:
            code, message = api_error_details(error)
            logger.error('Triangulación fallida: usuario=%s codigo=%s', user_id, code)
            await update.effective_message.reply_text(rejected_reason(error) or message)
            return
        if image or city:
            caption = (f"Triangulación de {data['antenas']} antenas. Morado: zona común y su centro; "
                       'rombo negro: punto por azimuts; amarillo: cruces de azimut.')
            await send_photos(update.effective_message, image or city, city if image else None, caption, 'triangulacion')
        else:
            await update.effective_message.reply_text('No se pudo dibujar el mapa de fondo; van los resultados.')
        await update.effective_message.reply_text(format_summary(data), protect_content=True,
                                                  link_preview_options=LinkPreviewOptions(is_disabled=True))

    active_maigret = {}

    async def maigret_command(update, context, args=None):
        if not await authorized(update):
            return
        args = context.args if args is None else args
        if not args:
            await start_prompt(update, 'maigret')
            return
        user_id = update.effective_user.id
        message = update.effective_message
        now = time.monotonic()
        if now - last_query.get(user_id, float('-inf')) < 2:
            await message.reply_text('Espera dos segundos entre consultas.')
            return
        try:
            username, mode = maigret_arguments(args)
        except ValueError as error:
            await message.reply_text(str(error))
            return
        if active_maigret.get(user_id, 0) >= MAX_ACTIVE_MAIGRET_PER_USER:
            await message.reply_text('Ya tienes dos búsquedas de Maigret en curso. Espera a que termine alguna.')
            return
        last_query[user_id] = now
        try:
            started = await start_maigret(api_client, username, mode, user_id)
        except Exception as error:
            code, error_message = api_error_details(error)
            logger.error('Maigret fallido: usuario=%s codigo=%s', user_id, code)
            await message.reply_text(error_message)
            return
        await message.reply_text(f'Búsqueda de @{username} en cola ({MAIGRET_MODES[mode]}). '
                                 'Te aviso aquí cuando termine; puede tardar varios minutos.')

        async def send_text(text):
            await message.reply_text(text, protect_content=True, link_preview_options=LinkPreviewOptions(is_disabled=True))

        async def send_report(search_id, name):
            try:
                report = await maigret_report(api_client, search_id, user_id)
                await message.reply_document(document=report, filename=f'Maigret-{name}.html', protect_content=True)
            except Exception as error:
                logger.error('Reporte Maigret fallido: usuario=%s codigo=%s', user_id, api_error_details(error)[0])

        async def follow():
            try:
                await follow_search(started['id'], mode, lambda search_id: maigret_status(api_client, search_id, user_id),
                                    send_text, send_report)
            except Exception as error:
                logger.error('Seguimiento Maigret fallido: usuario=%s error=%s', user_id, type(error).__name__)
            finally:
                active_maigret[user_id] -= 1

        # Following runs in the background so the bot keeps answering other commands meanwhile.
        active_maigret[user_id] = active_maigret.get(user_id, 0) + 1
        context.application.create_task(follow())

    active_spiderfoot = {}

    async def spiderfoot_command(update, context, args=None):
        if not await authorized(update):
            return
        args = context.args if args is None else args
        if not args:
            await start_prompt(update, 'spiderfoot')
            return
        user_id = update.effective_user.id
        message = update.effective_message
        now = time.monotonic()
        if now - last_query.get(user_id, float('-inf')) < 2:
            await message.reply_text('Espera dos segundos entre consultas.')
            return
        try:
            kind, target, mode = spiderfoot_arguments(args)
        except ValueError as error:
            await message.reply_text(str(error))
            return
        if active_spiderfoot.get(user_id, 0) >= MAX_ACTIVE_SPIDERFOOT_PER_USER:
            await message.reply_text('Ya tienes dos búsquedas de SpiderFoot en curso. Espera a que termine alguna.')
            return
        last_query[user_id] = now
        try:
            started = await start_spiderfoot(api_client, kind, target, mode, user_id)
        except Exception as error:
            code, error_message = api_error_details(error)
            logger.error('SpiderFoot fallido: usuario=%s codigo=%s', user_id, code)
            await message.reply_text(rejected_reason(error) or error_message)
            return
        await message.reply_text(f"Búsqueda de {started.get('target', target)} ({started.get('type_label', '')}) en cola "
                                 f'({SPIDERFOOT_MODES[mode]}). Te aviso aquí cuando termine.')

        async def send_text(text):
            await message.reply_text(text, protect_content=True, link_preview_options=LinkPreviewOptions(is_disabled=True))

        async def send_csv(search_id, name):
            try:
                csv = await spiderfoot_csv(api_client, search_id, user_id)
                safe_name = ''.join(char if char.isalnum() or char in '@._-' else '_' for char in name)
                await message.reply_document(document=csv, filename=f'SpiderFoot-{safe_name}.csv', protect_content=True)
            except Exception as error:
                logger.error('CSV SpiderFoot fallido: usuario=%s codigo=%s', user_id, api_error_details(error)[0])

        async def follow():
            try:
                await follow_spiderfoot(started['id'], mode, lambda search_id: spiderfoot_status(api_client, search_id, user_id),
                                        send_text, send_csv)
            except Exception as error:
                logger.error('Seguimiento SpiderFoot fallido: usuario=%s error=%s', user_id, type(error).__name__)
            finally:
                active_spiderfoot[user_id] -= 1

        active_spiderfoot[user_id] = active_spiderfoot.get(user_id, 0) + 1
        context.application.create_task(follow())

    async def post_init(application):
        await application.bot.set_my_commands([
            BotCommand('linea', 'Consultar una línea'),
            BotCommand('imei', 'Consultar un IMEI'),
            BotCommand('antena', 'Consultar ubicacion de antena'),
            BotCommand('cobertura', 'Mapa de cobertura: coordenadas, azimut y alcance'),
            BotCommand('maigret', 'Buscar un nombre de usuario en sitios públicos'),
            BotCommand('spiderfoot', 'OSINT de dominio, IP, correo, teléfono, usuario o nombre'),
            BotCommand('triangulacion', 'Zona probable entre varias antenas'),
            BotCommand('ayuda', 'Ver comandos y ejemplos'),
            BotCommand('miid', 'Ver tu ID de Telegram'),
            BotCommand('cancelar', 'Salir de la pregunta pendiente'),
        ])

    async def on_error(update, context):
        # No registrar objetos Update ni errores HTTP: pueden contener datos o el token.
        from telegram.error import TimedOut
        if isinstance(context.error, TimedOut):
            logger.error('Telegram no respondió dentro del tiempo de espera; no se pudo confirmar la operación.')
            return
        logger.error('Error del bot: %s', type(context.error).__name__)

    async def post_shutdown(application):
        await api_client.aclose()

    # The environment proxy times out for Telegram; use the verified direct route.
    def telegram_request():
        return HTTPXRequest(connect_timeout=30, read_timeout=60, write_timeout=60, pool_timeout=10,
                            httpx_kwargs={'trust_env': False})

    application = (Application.builder().token(token)
                   .request(telegram_request()).get_updates_request(telegram_request())
                   .post_init(post_init).post_shutdown(post_shutdown).build())
    cancel_text = filters.Regex(r'^/cancelar(?:@\w+)?(?:\s|$)')
    application.add_handler(MessageHandler(filters.Regex(r'^/') & ~cancel_text, drop_prompt), group=-1)
    application.add_handler(CommandHandler(['start', 'ayuda', 'help'], help_command))
    application.add_handler(CommandHandler('cancelar', cancel_command))
    application.add_handler(CommandHandler('miid', my_id))
    application.add_handler(CommandHandler('cobertura', coverage_command))
    application.add_handler(CommandHandler('maigret', maigret_command))
    application.add_handler(CommandHandler('spiderfoot', spiderfoot_command))
    application.add_handler(CommandHandler('triangulacion', triangulation_command))
    handlers = {command: search_handler(command) for command in ('linea', 'imei', 'antena')}
    handlers.update(maigret=maigret_command, spiderfoot=spiderfoot_command, triangulacion=triangulation_command)
    for command in ('linea', 'imei', 'antena'):
        application.add_handler(CommandHandler(command, handlers[command]))
    application.add_handler(line_alias_handler(handlers['linea']))
    # Plain text only answers a pending question; commands keep their own handlers.
    application.add_handler(MessageHandler(filters.TEXT & ~filters.Regex(r'^/'), prompt_reply))
    application.add_handler(CallbackQueryHandler(prompt_button, pattern=r'^guia:'))
    application.add_error_handler(on_error)
    from telegram.error import NetworkError
    try:
        application.run_polling(allowed_updates=['message', 'callback_query'], drop_pending_updates=True, bootstrap_retries=3)
    except NetworkError:
        raise SystemExit('No fue posible conectar con Telegram después de los reintentos. Revisa la conexión a Internet y el acceso a api.telegram.org:443.') from None


if __name__ == '__main__':
    main()
