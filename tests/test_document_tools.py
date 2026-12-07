import struct
import subprocess
import tempfile
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


@unittest.skipUnless(Path("/opt/workbench/bootstrap.py").is_file(),
                     "run inside a disposable agent image container")
class DocumentToolsTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def convert(self, source, extension):
        result = subprocess.run(
            ["/usr/bin/soffice", "--headless", f"-env:UserInstallation={self.root.as_uri()}/profile",
             "--convert-to", extension, "--outdir", str(self.root), str(source)],
            capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        output = source.with_suffix("." + extension)
        self.assertTrue(output.is_file(), result.stdout + result.stderr)
        return output

    def flat_document(self, name, kind, body, styles=""):
        source = self.root / name
        source.write_text(
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
            'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
            'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" '
            'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" '
            'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" '
            'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" '
            'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" '
            'xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2" '
            f'office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.{kind}">'
            f'{styles}<office:body>{body}</office:body></office:document>',
            encoding="utf-8",
        )
        return source

    def test_word_and_every_slide_convert_to_readable_rasterizable_pdf(self):
        word = self.flat_document("word.fodt", "text",
                                  "<office:text><text:p>Workbench document check</text:p></office:text>")
        slides = self.flat_document(
            "slides.fodp", "presentation",
            "<office:presentation>" + "".join(
                f'<draw:page draw:name="slide{number}" draw:master-page-name="Default">'
                '<draw:frame svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="5cm">'
                f'<draw:text-box><text:p>Workbench slide {number}</text:p></draw:text-box>'
                '</draw:frame></draw:page>' for number in (1, 2)
            ) + "</office:presentation>",
            '<office:automatic-styles><style:page-layout style:name="layout">'
            '<style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm" '
            'style:print-orientation="landscape"/></style:page-layout></office:automatic-styles>'
            '<office:master-styles><style:master-page style:name="Default" '
            'style:page-layout-name="layout"/></office:master-styles>',
        )
        for source, pages, texts in ((word, 1, ("Workbench document check",)),
                                     (slides, 2, ("Workbench slide 1", "Workbench slide 2"))):
            with self.subTest(source=source.name):
                pdf = self.convert(source, "pdf")
                info = subprocess.check_output(["/usr/bin/pdfinfo", str(pdf)], text=True, timeout=15)
                self.assertRegex(info, rf"Pages:\s+{pages}\b")
                text = subprocess.check_output(["/usr/bin/pdftotext", str(pdf), "-"], text=True, timeout=15)
                for expected in texts:
                    self.assertIn(expected, text)
                for page in range(1, pages + 1):
                    output = self.root / f"{source.stem}-{page}"
                    subprocess.run(
                        ["/usr/bin/pdftoppm", "-f", str(page), "-l", str(page), "-singlefile",
                         "-scale-to", "400", "-png", str(pdf), str(output)],
                        check=True, capture_output=True, timeout=30,
                    )
                    data = output.with_suffix(".png").read_bytes()
                    self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n")
                    self.assertTrue(all(size > 0 for size in struct.unpack(">II", data[16:24])))

    def test_calc_exports_recalculated_formula_cache(self):
        sheet = self.flat_document(
            "formula.fods", "spreadsheet",
            '<office:spreadsheet><table:table table:name="Sheet1">'
            '<table:table-row><table:table-cell office:value-type="float" office:value="2">'
            '<text:p>2</text:p></table:table-cell></table:table-row>'
            '<table:table-row><table:table-cell office:value-type="float" office:value="3">'
            '<text:p>3</text:p></table:table-cell></table:table-row>'
            '<table:table-row><table:table-cell table:formula="of:=SUM([.A1:.A2])" '
            'office:value-type="float" office:value="0"><text:p>0</text:p>'
            '</table:table-cell></table:table-row></table:table></office:spreadsheet>',
        )
        with zipfile.ZipFile(self.convert(sheet, "xlsx")) as archive:
            xml = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
        ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        cell = xml.find(".//s:c[@r='A3']", ns)
        self.assertIsNotNone(cell)
        self.assertEqual(cell.findtext("s:f", namespaces=ns), "SUM(A1:A2)")
        self.assertEqual(float(cell.findtext("s:v", namespaces=ns)), 5.0)


if __name__ == "__main__":
    unittest.main()
