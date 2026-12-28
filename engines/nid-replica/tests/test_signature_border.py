# -*- coding: utf-8 -*-
"""Preserve applicant scans and keep authority ink cleanup separate."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from PIL import Image, ImageDraw  # noqa: E402
import build_output  # noqa: E402


def synthetic_sign(w=272, h=130, frame=True):
    img = Image.new("RGB", (w, h), (255, 255, 255))
    d = ImageDraw.Draw(img)
    if frame:
        d.rectangle([0, 0, w - 1, h - 1], outline=(0, 0, 0), width=3)
    d.line([(40, 90), (90, 40), (140, 85), (200, 45)], fill=(20, 20, 120), width=5)
    return img


class SignatureBorderTest(unittest.TestCase):
    def test_white_background_transparent_size_kept(self):
        out = build_output._signature_transparent(synthetic_sign(frame=False))
        self.assertEqual(out.size, (272, 130))
        alpha = out.getchannel("A")
        self.assertEqual(alpha.getpixel((2, 2)), 0)
        self.assertEqual(alpha.getpixel((269, 127)), 0)
        self.assertIsNotNone(alpha.getbbox())  # ink survives

    def test_frame_border_removed_ink_kept(self):
        out = build_output._signature_transparent(synthetic_sign(frame=True))
        alpha = out.getchannel("A")
        for y in (0, 1, 2, 127, 128, 129):
            row = [alpha.getpixel((x, y)) for x in range(272)]
            self.assertEqual(max(row), 0, "frame row %d still visible" % y)
        for x in (0, 1, 2, 269, 270, 271):
            col = [alpha.getpixel((x, y)) for y in range(130)]
            self.assertEqual(max(col), 0, "frame col %d still visible" % x)
        self.assertIsNotNone(alpha.getbbox())  # signature ink survives

    def test_applicant_scan_preserves_background_and_strokes(self):
        for color in ((220, 195, 145, 255), (255, 255, 255, 255), (10, 20, 30, 0)):
            scan = Image.new("RGBA", (260, 130), color)
            ImageDraw.Draw(scan).line((0, 10, 259, 70), fill="blue", width=3)
            fitted = build_output._fit_signature(scan, 272 / 130)
            self.assertEqual(fitted.crop((6, 0, 266, 130)).tobytes(), scan.tobytes())

    def test_duplicate_prefix_tail(self):
        from make_fields import clean_bn
        for prefix in ("মোঃাঃ", "মোঃাঃ", "মোঃ"):
            self.assertEqual(clean_bn(prefix + " করিম"), "মোঃ করিম")
        self.assertEqual(clean_bn("মোহাম্মদ করিম"), "মোহাম্মদ করিম")

    def test_fit_padding_transparent_not_white(self):
        out = build_output._fit_signature(synthetic_sign(), slot_ar=4.0)
        self.assertAlmostEqual(out.width / out.height, 4.0, delta=0.05)
        alpha = out.getchannel("A")
        self.assertEqual(alpha.getpixel((1, 1)), 0)
        self.assertEqual(alpha.getpixel((out.width - 2, out.height - 2)), 0)

    def test_blank_signature_no_ink(self):
        out = build_output._signature_transparent(Image.new("RGB", (272, 130), (255, 255, 255)))
        self.assertIsNone(out.getchannel("A").getbbox())


if __name__ == "__main__":
    unittest.main()
