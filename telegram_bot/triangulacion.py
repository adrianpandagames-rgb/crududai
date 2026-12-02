import base64
import math
import re

MIN_ANTENNAS = 2
MAX_ANTENNAS = 10
DEFAULT_RANGE = 1000
DEFAULT_OPENING = 90
MAX_RANGE = 50000
MAX_CROSSINGS_LISTED = 12

USAGE = ('Envía una antena por línea: latitud, longitud, azimut, alcance_m, apertura°\n'
         'Azimut, alcance y apertura son opcionales (alcance 1000 m y apertura 90° si faltan). '
         'Usa - para una antena sin azimut.\n'
         'Ejemplo:\n'
         '/triangulacion\n'
         '29.0700, -110.9500, 0, 2000, 90\n'
         '29.0800, -110.9650, 90, 2000\n'
         '29.0900, -110.9400, -, 1500')
PLACEHOLDER = '29.07 -110.95 0 2000 90'


def _number(value, line, name):
    try:
        number = float(value.rstrip('°º').rstrip('m'))
    except ValueError:
        raise ValueError(f'Línea {line}: {name} debe ser un número con punto decimal.') from None
    if not math.isfinite(number):
        raise ValueError(f'Línea {line}: {name} no es válido.')
    return number


def parse_antennas(text):
    """One antenna per line, the same format as «Pegar varias antenas» on the web page."""
    antennas = []
    lines = [line for line in (text or '').splitlines() if line.strip()]
    for index, line in enumerate(lines, start=1):
        parts = [part for part in re.split(r'[\s,;]+', line.strip()) if part]
        if len(parts) < 2 or len(parts) > 5:
            raise ValueError(f'Línea {index}: escribe latitud y longitud, y si quieres azimut, alcance y apertura.')
        lat = _number(parts[0], index, 'la latitud')
        lng = _number(parts[1], index, 'la longitud')
        if not (-85 <= lat <= 85 and -180 <= lng <= 180):
            raise ValueError(f'Línea {index}: latitud de -85 a 85 y longitud de -180 a 180.')
        azimuth = None
        if len(parts) > 2 and parts[2] != '-':
            azimuth = _number(parts[2], index, 'el azimut')
            if not 0 <= azimuth <= 360:
                raise ValueError(f'Línea {index}: el azimut va de 0 a 360.')
        reach = _number(parts[3], index, 'el alcance') if len(parts) > 3 else DEFAULT_RANGE
        if not 1 <= reach <= MAX_RANGE:
            raise ValueError(f'Línea {index}: el alcance va de 1 a {MAX_RANGE} m.')
        opening = _number(parts[4], index, 'la apertura') if len(parts) > 4 else DEFAULT_OPENING
        if not 1 <= opening <= 360:
            raise ValueError(f'Línea {index}: la apertura va de 1 a 360°.')
        antennas.append({'lat': lat, 'lng': lng, 'azimut': azimuth, 'alcance': reach, 'apertura': opening})
    if not MIN_ANTENNAS <= len(antennas) <= MAX_ANTENNAS:
        raise ValueError(f'Envía de {MIN_ANTENNAS} a {MAX_ANTENNAS} antenas, una por línea.\n\n{USAGE}')
    return antennas


def command_text(message_text):
    """What follows /triangulacion (or /triangulacion@bot), keeping the line breaks."""
    return re.sub(r'^/\S+\s*', '', (message_text or '').strip(), count=1)


async def triangulate(client, antennas, user_id):
    # Nothing is stored on the server, so repeating the request is harmless, but a map is not re-rendered twice.
    response = await client.post('api/bot/triangulacion', json={'antenas': antennas},
                                 headers={'X-Telegram-User-Id': str(user_id)}, timeout=60)
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict) or not isinstance(data.get('cruces'), list) or not isinstance(data.get('antenas'), int):
        raise ValueError('Respuesta de API inválida.')
    return data, _png(data.get('imagen')), _png(data.get('imagenCiudad'))


def _png(value):
    """A base64 PNG from the API, or None when it is missing or is not a PNG."""
    if not isinstance(value, str):
        return None
    image = base64.b64decode(value, validate=True)
    return image if image.startswith(b'\x89PNG\r\n\x1a\n') else None


def _distance(metres):
    return f'{metres / 1000:.2f} km' if metres >= 1000 else f'{metres} m'


def _area(square_metres):
    return f'{square_metres / 1e6:.2f} km²' if square_metres >= 1e6 else f'{square_metres:,} m²'.replace(',', ' ')


def _point(lat, lng):
    return f'{lat:.6f}, {lng:.6f}\nhttps://www.google.com/maps?q={lat:.6f},{lng:.6f}'


def _from_antennas(rows):
    return '\n'.join(f"  {i}. {_distance(row['distancia'])} · rumbo {row['rumbo']}°"
                     f"{'' if row['cubre'] else ' · NO lo cubre'}" for i, row in enumerate(rows, start=1))


def format_summary(data):
    parts = [f"Triangulación de {data['antenas']} antenas"]
    zone = data.get('zona')
    if zone:
        parts.append(f"★ Zona común: {_area(zone['area'])}\nCentro (ubicación estimada):\n{_point(zone['lat'], zone['lng'])}\n"
                     f"Desde cada antena:\n{_from_antennas(zone['desde'])}")
    else:
        alone = data.get('sinTraslape') or []
        pairs = ', '.join(f'{i}–{j}' for i, j in data.get('traslapes') or []) or 'ninguno'
        parts.append('No hay una zona donde se traslapen todas las antenas.'
                     + (f"\nNo se traslapa con ninguna otra: antena {', '.join(map(str, alone))}." if alone else '')
                     + f'\nPares que sí se traslapan: {pairs}.\nRevisa los datos o prueba con más alcance o apertura.')
    point = data.get('puntoAzimuts')
    if point:
        parts.append(f"◆ Punto por azimuts:\n{_point(point['lat'], point['lng'])}\nDesde cada antena:\n{_from_antennas(point['desde'])}")
    crossings = data.get('cruces') or []
    if crossings:
        # Ten antennas make up to 45 crossings; a Telegram message holds 4096 characters.
        shown = crossings[:MAX_CROSSINGS_LISTED]
        parts.append('Cruces de azimut dentro del alcance:\n' + '\n'.join(
            f"  {c['antenas'][0]} y {c['antenas'][1]}: {c['lat']:.6f}, {c['lng']:.6f}" for c in shown)
            + (f'\n  … y {len(crossings) - len(shown)} más (en el mapa).' if len(crossings) > len(shown) else ''))
    parts.append('Cobertura ilustrativa: sectores ideales, sin terreno ni edificios.')
    return '\n\n'.join(parts)
