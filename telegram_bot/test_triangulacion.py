import asyncio
import base64
import unittest

from .prompts import Prompts
from .triangulacion import command_text, format_summary, parse_antennas, triangulate

LIST = '29.0700, -110.9500, 0, 2000, 90\n\n29.08;-110.965;90;2000\n29.09 -110.94 - 1500'


class ParseTests(unittest.TestCase):
    def test_one_antenna_per_line_with_defaults(self):
        antennas = parse_antennas(LIST)
        self.assertEqual(antennas[0], {'lat': 29.07, 'lng': -110.95, 'azimut': 0.0, 'alcance': 2000.0, 'apertura': 90.0})
        self.assertEqual(antennas[1], {'lat': 29.08, 'lng': -110.965, 'azimut': 90.0, 'alcance': 2000.0, 'apertura': 90})
        self.assertEqual(antennas[2], {'lat': 29.09, 'lng': -110.94, 'azimut': None, 'alcance': 1500.0, 'apertura': 90})

    def test_wrong_lines_name_the_line(self):
        for text, fragment in [('29.07 -110.95', 'de 2 a 10'), ('29.07 -110.95\n95 10', 'Línea 2'),
                               ('29.07 -110.95 400\n29 -110', 'azimut'), ('29.07 -110.95 1 0\n29 -110', 'alcance'),
                               ('29.07 abc\n29 -110', 'longitud'), ('\n'.join(['29 -110'] * 11), 'de 2 a 10')]:
            with self.assertRaises(ValueError) as caught:
                parse_antennas(text)
            self.assertIn(fragment, str(caught.exception))

    def test_command_text_keeps_the_lines(self):
        self.assertEqual(command_text('/triangulacion 29 -110\n28 -111'), '29 -110\n28 -111')
        self.assertEqual(command_text('/triangulacion@MiBot\n29 -110\n28 -111'), '29 -110\n28 -111')
        self.assertEqual(command_text('/triangulacion'), '')


class PromptTests(unittest.TestCase):
    def test_the_answer_keeps_its_line_breaks(self):
        prompts = Prompts()
        prompts.start(1, 'triangulacion')
        with self.assertRaises(ValueError):
            prompts.answer(1, '29 -110')
        self.assertIsNotNone(prompts.get(1), 'a wrong answer keeps the question open')
        self.assertEqual(prompts.answer(1, LIST), ('run', 'triangulacion', LIST))
        self.assertIsNone(prompts.get(1))


class Response:
    def __init__(self, data):
        self.data = data

    def raise_for_status(self):
        pass

    def json(self):
        return self.data


class Client:
    def __init__(self, data):
        self.data = data
        self.calls = []

    async def post(self, path, **kwargs):
        self.calls.append((path, kwargs))
        return Response(self.data)


PNG = b'\x89PNG\r\n\x1a\n' + b'0' * 10
SUMMARY = {
    'antenas': 3,
    'zona': {'lat': 29.08, 'lng': -110.95, 'area': 2500000, 'desde': [{'distancia': 1000, 'rumbo': 180, 'cubre': True}] * 2
             + [{'distancia': 300, 'rumbo': 10, 'cubre': False}]},
    'puntoAzimuts': {'lat': 29.0801, 'lng': -110.9502, 'desde': [{'distancia': 1001, 'rumbo': 181, 'cubre': True}] * 3},
    'cruces': [{'antenas': [1, 2], 'lat': 29.08, 'lng': -110.95}] * 15,
    'traslapes': [[1, 2], [1, 3], [2, 3]], 'sinTraslape': [],
}


class ApiTests(unittest.TestCase):
    def test_sends_the_antennas_and_reads_the_map(self):
        city_png = PNG + b'city'
        client = Client({**SUMMARY, 'imagen': base64.b64encode(PNG).decode(), 'imagenCiudad': base64.b64encode(city_png).decode()})
        data, image, city = asyncio.run(triangulate(client, parse_antennas(LIST), 42))
        self.assertEqual(image, PNG)
        self.assertEqual(city, city_png)
        path, kwargs = client.calls[0]
        self.assertEqual(path, 'api/bot/triangulacion')
        self.assertEqual(kwargs['headers'], {'X-Telegram-User-Id': '42'})
        self.assertEqual(len(kwargs['json']['antenas']), 3)

    def test_a_missing_or_bad_image_still_gives_the_summary(self):
        for imagen in (None, base64.b64encode(b'not a png').decode()):
            data, image, city = asyncio.run(triangulate(Client({**SUMMARY, 'imagen': imagen}), parse_antennas(LIST), 1))
            self.assertIsNone(image)
            self.assertIsNone(city)
            self.assertEqual(data['antenas'], 3)


class SummaryTests(unittest.TestCase):
    def test_the_summary_fits_a_message_and_flags_what_is_not_covered(self):
        text = format_summary(SUMMARY)
        self.assertIn('2.50 km²', text)
        self.assertIn('https://www.google.com/maps?q=29.080000,-110.950000', text)
        self.assertIn('NO lo cubre', text)
        self.assertIn('y 3 más', text)
        self.assertLess(len(text), 4096)

    def test_without_common_area_it_names_the_antenna_left_out(self):
        text = format_summary({**SUMMARY, 'zona': None, 'puntoAzimuts': None, 'cruces': [], 'traslapes': [[1, 2]], 'sinTraslape': [3]})
        self.assertIn('No hay una zona', text)
        self.assertIn('antena 3', text)
        self.assertIn('1–2', text)


if __name__ == '__main__':
    unittest.main()


class SendPhotosTests(unittest.IsolatedAsyncioTestCase):
    async def test_two_maps_go_as_one_album_and_one_map_alone(self):
        from unittest.mock import AsyncMock
        from .coverage import CITY_CAPTION, send_photos
        message = AsyncMock()
        await send_photos(message, PNG, PNG + b'city', 'Detalle', 'triangulacion')
        media = message.reply_media_group.call_args.kwargs['media']
        self.assertEqual([m.caption for m in media], ['Detalle', CITY_CAPTION])
        self.assertFalse(message.reply_media_group.call_args.kwargs['protect_content'])
        message.reply_photo.assert_not_called()
        alone = AsyncMock()
        await send_photos(alone, PNG, None, 'Detalle', 'triangulacion')
        self.assertEqual(alone.reply_photo.call_args.kwargs['caption'], 'Detalle')
        alone.reply_media_group.assert_not_called()
