#!/usr/bin/env python3
"""Pure macOS CoreFoundation / CoreGraphics / CoreText / ImageIO via ctypes.

Works with Apple's stock /usr/bin/python3 (Python 3.9.6) with zero third-party
dependencies and without ever loading AppKit, PDFKit, HIToolbox, UIFoundation,
or NSApplication (guaranteeing zero macOS LaunchServices check-in / Dock flash).

Exported API:
    AVAILABLE
    MAX_TEXT_CHARS
    pdf_page_count(source_path)
    render_pdf_page_to_png(source_path, page_number, out_png_path, max_pixels=2048)
    extract_pdf_page_text(source_path, page_number)
    render_slide_to_png(slide_spec, out_png_path, max_pixels=1920)
"""
import contextlib
import ctypes
import math
import os
import re
import sys
import threading

AVAILABLE = False

MAX_TEXT_CHARS = 512 * 1024
_MAX_PDF_OPERATORS = 500000
_MAX_XOBJECT_DEPTH = 8
_MAX_GSTATE_DEPTH = 64
_MAX_CMAP_BYTES = 4 * 1024 * 1024
_MAX_BFRANGE_SPAN = 65536
_MAX_IMAGE_PIXELS = 64000000
_MAX_IMAGE_DIM = 16384

_IS_64BIT = ctypes.sizeof(ctypes.c_void_p) == 8
CGFloat = ctypes.c_double if _IS_64BIT else ctypes.c_float
CFIndex = ctypes.c_long
CGPDFReal = CGFloat
CGPDFInteger = ctypes.c_long

_K_CF_STRING_ENCODING_UTF8 = 0x08000100
_K_CF_NUMBER_SINT64_TYPE = 4
_K_CF_NUMBER_FLOAT64_TYPE = 6

_K_CG_PDF_MEDIA_BOX = 0
_K_CG_PDF_CROP_BOX = 1
_K_CG_IMAGE_ALPHA_PREMULTIPLIED_LAST = 1
_K_CG_INTERPOLATION_HIGH = 3
_K_CG_PATH_FILL = 0
_K_CG_PATH_STROKE = 2
_K_CG_PATH_FILL_STROKE = 3

_K_CG_PDF_OBJECT_TYPE_INTEGER = 3
_K_CG_PDF_OBJECT_TYPE_REAL = 4
_K_CG_PDF_OBJECT_TYPE_NAME = 5
_K_CG_PDF_OBJECT_TYPE_STRING = 6
_K_CG_PDF_OBJECT_TYPE_DICTIONARY = 8

_K_CT_TEXT_ALIGNMENT_LEFT = 0
_K_CT_TEXT_ALIGNMENT_RIGHT = 1
_K_CT_TEXT_ALIGNMENT_CENTER = 2
_K_CT_TEXT_ALIGNMENT_JUSTIFIED = 3
_K_CT_LINE_BREAK_BY_WORD_WRAPPING = 0

_K_CT_PARA_SPEC_ALIGNMENT = 0
_K_CT_PARA_SPEC_FIRST_LINE_HEAD_INDENT = 1
_K_CT_PARA_SPEC_HEAD_INDENT = 2
_K_CT_PARA_SPEC_LINE_BREAK_MODE = 6
_K_CT_PARA_SPEC_LINE_HEIGHT_MULTIPLE = 7
_K_CT_PARA_SPEC_PARAGRAPH_SPACING = 11

_K_CT_FONT_TRAIT_ITALIC = 1 << 0
_K_CT_FONT_TRAIT_BOLD = 1 << 1

_STDERR_LOCK = threading.Lock()
_CGPDFOperatorCallback = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p)


class CFRange(ctypes.Structure):
    _fields_ = [("location", CFIndex), ("length", CFIndex)]


class CGPoint(ctypes.Structure):
    _fields_ = [("x", CGFloat), ("y", CGFloat)]


class CGSize(ctypes.Structure):
    _fields_ = [("width", CGFloat), ("height", CGFloat)]


class CGRect(ctypes.Structure):
    _fields_ = [("origin", CGPoint), ("size", CGSize)]


class CGAffineTransform(ctypes.Structure):
    _fields_ = [
        ("a", CGFloat),
        ("b", CGFloat),
        ("c", CGFloat),
        ("d", CGFloat),
        ("tx", CGFloat),
        ("ty", CGFloat),
    ]


class CTParagraphStyleSetting(ctypes.Structure):
    _fields_ = [
        ("spec", ctypes.c_uint32),
        ("valueSize", ctypes.c_size_t),
        ("value", ctypes.c_void_p),
    ]


_IDENTITY_TRANSFORM = CGAffineTransform(1.0, 0.0, 0.0, 1.0, 0.0, 0.0)

_cf = None
_cg = None
_ct = None
_iio = None

_K_CT_FONT_ATTR = None
_K_CT_FG_COLOR_ATTR = None
_K_CT_PARA_STYLE_ATTR = None
_K_CG_COLORSPACE_SRGB = None

_K_CF_BOOLEAN_TRUE = None
_K_CF_BOOLEAN_FALSE = None
_K_CF_TYPE_DICT_KEY_CBS = None
_K_CF_TYPE_DICT_VAL_CBS = None

_K_CG_IMG_PROP_PIXEL_WIDTH = None
_K_CG_IMG_PROP_PIXEL_HEIGHT = None
_K_CG_IMG_SRC_THUMB_ALWAYS = None
_K_CG_IMG_SRC_THUMB_TRANSFORM = None
_K_CG_IMG_SRC_CACHE_IMMED = None
_K_CG_IMG_SRC_THUMB_MAX_PX = None


def _init_frameworks():
    global AVAILABLE, _cf, _cg, _ct, _iio
    global _K_CT_FONT_ATTR, _K_CT_FG_COLOR_ATTR, _K_CT_PARA_STYLE_ATTR, _K_CG_COLORSPACE_SRGB
    global _K_CF_BOOLEAN_TRUE, _K_CF_BOOLEAN_FALSE
    global _K_CF_TYPE_DICT_KEY_CBS, _K_CF_TYPE_DICT_VAL_CBS
    global _K_CG_IMG_PROP_PIXEL_WIDTH, _K_CG_IMG_PROP_PIXEL_HEIGHT
    global _K_CG_IMG_SRC_THUMB_ALWAYS, _K_CG_IMG_SRC_THUMB_TRANSFORM
    global _K_CG_IMG_SRC_CACHE_IMMED, _K_CG_IMG_SRC_THUMB_MAX_PX

    if sys.platform != "darwin":
        return

    try:
        _cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        _cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        _ct = ctypes.CDLL("/System/Library/Frameworks/CoreText.framework/CoreText")
        _iio = ctypes.CDLL("/System/Library/Frameworks/ImageIO.framework/ImageIO")

        # CoreFoundation
        _cf.CFRelease.argtypes = [ctypes.c_void_p]
        _cf.CFRelease.restype = None

        _cf.CFURLCreateFromFileSystemRepresentation.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, CFIndex, ctypes.c_bool,
        ]
        _cf.CFURLCreateFromFileSystemRepresentation.restype = ctypes.c_void_p

        _cf.CFStringCreateWithBytes.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, CFIndex, ctypes.c_uint32, ctypes.c_bool,
        ]
        _cf.CFStringCreateWithBytes.restype = ctypes.c_void_p

        _cf.CFDataCreate.argtypes = [ctypes.c_void_p, ctypes.c_char_p, CFIndex]
        _cf.CFDataCreate.restype = ctypes.c_void_p

        _cf.CFDataGetLength.argtypes = [ctypes.c_void_p]
        _cf.CFDataGetLength.restype = CFIndex

        _cf.CFDataGetBytePtr.argtypes = [ctypes.c_void_p]
        _cf.CFDataGetBytePtr.restype = ctypes.c_void_p

        _cf.CFDictionaryCreate.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_void_p),
            CFIndex,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        _cf.CFDictionaryCreate.restype = ctypes.c_void_p

        _cf.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        _cf.CFDictionaryGetValue.restype = ctypes.c_void_p

        _cf.CFNumberCreate.argtypes = [ctypes.c_void_p, CFIndex, ctypes.c_void_p]
        _cf.CFNumberCreate.restype = ctypes.c_void_p

        _cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, CFIndex, ctypes.c_void_p]
        _cf.CFNumberGetValue.restype = ctypes.c_bool

        _cf.CFAttributedStringCreateMutable.argtypes = [ctypes.c_void_p, CFIndex]
        _cf.CFAttributedStringCreateMutable.restype = ctypes.c_void_p

        _cf.CFAttributedStringGetLength.argtypes = [ctypes.c_void_p]
        _cf.CFAttributedStringGetLength.restype = CFIndex

        _cf.CFAttributedStringReplaceString.argtypes = [ctypes.c_void_p, CFRange, ctypes.c_void_p]
        _cf.CFAttributedStringReplaceString.restype = None

        _cf.CFAttributedStringSetAttribute.argtypes = [
            ctypes.c_void_p, CFRange, ctypes.c_void_p, ctypes.c_void_p,
        ]
        _cf.CFAttributedStringSetAttribute.restype = None

        # CoreGraphics - PDF Document, Pages & Content Scanner
        _cg.CGPDFDocumentCreateWithURL.argtypes = [ctypes.c_void_p]
        _cg.CGPDFDocumentCreateWithURL.restype = ctypes.c_void_p

        _cg.CGPDFDocumentRelease.argtypes = [ctypes.c_void_p]
        _cg.CGPDFDocumentRelease.restype = None

        _cg.CGPDFDocumentIsEncrypted.argtypes = [ctypes.c_void_p]
        _cg.CGPDFDocumentIsEncrypted.restype = ctypes.c_bool

        _cg.CGPDFDocumentIsUnlocked.argtypes = [ctypes.c_void_p]
        _cg.CGPDFDocumentIsUnlocked.restype = ctypes.c_bool

        _cg.CGPDFDocumentGetNumberOfPages.argtypes = [ctypes.c_void_p]
        _cg.CGPDFDocumentGetNumberOfPages.restype = ctypes.c_size_t

        _cg.CGPDFDocumentGetPage.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
        _cg.CGPDFDocumentGetPage.restype = ctypes.c_void_p

        _cg.CGPDFPageGetBoxRect.argtypes = [ctypes.c_void_p, ctypes.c_int32]
        _cg.CGPDFPageGetBoxRect.restype = CGRect

        _cg.CGPDFPageGetRotationAngle.argtypes = [ctypes.c_void_p]
        _cg.CGPDFPageGetRotationAngle.restype = ctypes.c_int

        _cg.CGPDFPageGetDrawingTransform.argtypes = [
            ctypes.c_void_p, ctypes.c_int32, CGRect, ctypes.c_int, ctypes.c_bool,
        ]
        _cg.CGPDFPageGetDrawingTransform.restype = CGAffineTransform

        _cg.CGPDFPageGetDictionary.argtypes = [ctypes.c_void_p]
        _cg.CGPDFPageGetDictionary.restype = ctypes.c_void_p

        _cg.CGContextDrawPDFPage.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        _cg.CGContextDrawPDFPage.restype = None

        _cg.CGPDFContentStreamCreateWithPage.argtypes = [ctypes.c_void_p]
        _cg.CGPDFContentStreamCreateWithPage.restype = ctypes.c_void_p

        _cg.CGPDFContentStreamCreateWithStream.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
        ]
        _cg.CGPDFContentStreamCreateWithStream.restype = ctypes.c_void_p

        _cg.CGPDFContentStreamRelease.argtypes = [ctypes.c_void_p]
        _cg.CGPDFContentStreamRelease.restype = None

        _cg.CGPDFOperatorTableCreate.argtypes = []
        _cg.CGPDFOperatorTableCreate.restype = ctypes.c_void_p

        _cg.CGPDFOperatorTableSetCallback.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, _CGPDFOperatorCallback,
        ]
        _cg.CGPDFOperatorTableSetCallback.restype = None

        _cg.CGPDFOperatorTableRelease.argtypes = [ctypes.c_void_p]
        _cg.CGPDFOperatorTableRelease.restype = None

        _cg.CGPDFScannerCreate.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
        _cg.CGPDFScannerCreate.restype = ctypes.c_void_p

        _cg.CGPDFScannerScan.argtypes = [ctypes.c_void_p]
        _cg.CGPDFScannerScan.restype = ctypes.c_bool

        _cg.CGPDFScannerRelease.argtypes = [ctypes.c_void_p]
        _cg.CGPDFScannerRelease.restype = None

        _cg.CGPDFScannerPopNumber.argtypes = [ctypes.c_void_p, ctypes.POINTER(CGPDFReal)]
        _cg.CGPDFScannerPopNumber.restype = ctypes.c_bool

        _cg.CGPDFScannerPopName.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_char_p)]
        _cg.CGPDFScannerPopName.restype = ctypes.c_bool

        _cg.CGPDFScannerPopString.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        _cg.CGPDFScannerPopString.restype = ctypes.c_bool

        _cg.CGPDFScannerPopArray.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        _cg.CGPDFScannerPopArray.restype = ctypes.c_bool

        _cg.CGPDFObjectGetType.argtypes = [ctypes.c_void_p]
        _cg.CGPDFObjectGetType.restype = ctypes.c_int

        _cg.CGPDFObjectGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
        _cg.CGPDFObjectGetValue.restype = ctypes.c_bool

        _cg.CGPDFStringGetLength.argtypes = [ctypes.c_void_p]
        _cg.CGPDFStringGetLength.restype = ctypes.c_size_t

        _cg.CGPDFStringGetBytePtr.argtypes = [ctypes.c_void_p]
        _cg.CGPDFStringGetBytePtr.restype = ctypes.c_void_p

        _cg.CGPDFArrayGetCount.argtypes = [ctypes.c_void_p]
        _cg.CGPDFArrayGetCount.restype = ctypes.c_size_t

        _cg.CGPDFArrayGetObject.argtypes = [
            ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_void_p),
        ]
        _cg.CGPDFArrayGetObject.restype = ctypes.c_bool

        _cg.CGPDFArrayGetNumber.argtypes = [
            ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(CGPDFReal),
        ]
        _cg.CGPDFArrayGetNumber.restype = ctypes.c_bool

        _cg.CGPDFDictionaryGetDictionary.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p),
        ]
        _cg.CGPDFDictionaryGetDictionary.restype = ctypes.c_bool

        _cg.CGPDFDictionaryGetStream.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p),
        ]
        _cg.CGPDFDictionaryGetStream.restype = ctypes.c_bool

        _cg.CGPDFDictionaryGetName.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_char_p),
        ]
        _cg.CGPDFDictionaryGetName.restype = ctypes.c_bool

        _cg.CGPDFDictionaryGetArray.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p),
        ]
        _cg.CGPDFDictionaryGetArray.restype = ctypes.c_bool

        _cg.CGPDFDictionaryGetObject.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p),
        ]
        _cg.CGPDFDictionaryGetObject.restype = ctypes.c_bool

        _cg.CGPDFStreamGetDictionary.argtypes = [ctypes.c_void_p]
        _cg.CGPDFStreamGetDictionary.restype = ctypes.c_void_p

        _cg.CGPDFStreamCopyData.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)]
        _cg.CGPDFStreamCopyData.restype = ctypes.c_void_p

        # CoreGraphics - Bitmap & Drawing
        _cg.CGColorSpaceCreateDeviceRGB.argtypes = []
        _cg.CGColorSpaceCreateDeviceRGB.restype = ctypes.c_void_p

        _cg.CGColorSpaceCreateWithName.argtypes = [ctypes.c_void_p]
        _cg.CGColorSpaceCreateWithName.restype = ctypes.c_void_p

        _cg.CGColorCreate.argtypes = [ctypes.c_void_p, ctypes.POINTER(CGFloat)]
        _cg.CGColorCreate.restype = ctypes.c_void_p

        _cg.CGBitmapContextCreate.argtypes = [
            ctypes.c_void_p, ctypes.c_size_t, ctypes.c_size_t,
            ctypes.c_size_t, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_uint32,
        ]
        _cg.CGBitmapContextCreate.restype = ctypes.c_void_p

        _cg.CGBitmapContextCreateImage.argtypes = [ctypes.c_void_p]
        _cg.CGBitmapContextCreateImage.restype = ctypes.c_void_p

        _cg.CGContextSaveGState.argtypes = [ctypes.c_void_p]
        _cg.CGContextSaveGState.restype = None

        _cg.CGContextRestoreGState.argtypes = [ctypes.c_void_p]
        _cg.CGContextRestoreGState.restype = None

        _cg.CGContextTranslateCTM.argtypes = [ctypes.c_void_p, CGFloat, CGFloat]
        _cg.CGContextTranslateCTM.restype = None

        _cg.CGContextRotateCTM.argtypes = [ctypes.c_void_p, CGFloat]
        _cg.CGContextRotateCTM.restype = None

        _cg.CGContextScaleCTM.argtypes = [ctypes.c_void_p, CGFloat, CGFloat]
        _cg.CGContextScaleCTM.restype = None

        _cg.CGContextConcatCTM.argtypes = [ctypes.c_void_p, CGAffineTransform]
        _cg.CGContextConcatCTM.restype = None

        _cg.CGContextSetRGBFillColor.argtypes = [
            ctypes.c_void_p, CGFloat, CGFloat, CGFloat, CGFloat,
        ]
        _cg.CGContextSetRGBFillColor.restype = None

        _cg.CGContextSetRGBStrokeColor.argtypes = [
            ctypes.c_void_p, CGFloat, CGFloat, CGFloat, CGFloat,
        ]
        _cg.CGContextSetRGBStrokeColor.restype = None

        _cg.CGContextSetLineWidth.argtypes = [ctypes.c_void_p, CGFloat]
        _cg.CGContextSetLineWidth.restype = None

        _cg.CGContextFillRect.argtypes = [ctypes.c_void_p, CGRect]
        _cg.CGContextFillRect.restype = None

        _cg.CGContextStrokeRect.argtypes = [ctypes.c_void_p, CGRect]
        _cg.CGContextStrokeRect.restype = None

        _cg.CGContextClipToRect.argtypes = [ctypes.c_void_p, CGRect]
        _cg.CGContextClipToRect.restype = None

        _cg.CGContextBeginPath.argtypes = [ctypes.c_void_p]
        _cg.CGContextBeginPath.restype = None

        _cg.CGContextAddPath.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        _cg.CGContextAddPath.restype = None

        _cg.CGContextAddEllipseInRect.argtypes = [ctypes.c_void_p, CGRect]
        _cg.CGContextAddEllipseInRect.restype = None

        _cg.CGContextMoveToPoint.argtypes = [ctypes.c_void_p, CGFloat, CGFloat]
        _cg.CGContextMoveToPoint.restype = None

        _cg.CGContextAddLineToPoint.argtypes = [ctypes.c_void_p, CGFloat, CGFloat]
        _cg.CGContextAddLineToPoint.restype = None

        _cg.CGContextStrokePath.argtypes = [ctypes.c_void_p]
        _cg.CGContextStrokePath.restype = None

        _cg.CGContextDrawPath.argtypes = [ctypes.c_void_p, ctypes.c_int32]
        _cg.CGContextDrawPath.restype = None

        _cg.CGContextSetTextMatrix.argtypes = [ctypes.c_void_p, CGAffineTransform]
        _cg.CGContextSetTextMatrix.restype = None

        _cg.CGContextDrawImage.argtypes = [ctypes.c_void_p, CGRect, ctypes.c_void_p]
        _cg.CGContextDrawImage.restype = None

        _cg.CGContextSetInterpolationQuality.argtypes = [ctypes.c_void_p, ctypes.c_int32]
        _cg.CGContextSetInterpolationQuality.restype = None

        _cg.CGContextSetShouldAntialias.argtypes = [ctypes.c_void_p, ctypes.c_bool]
        _cg.CGContextSetShouldAntialias.restype = None

        _cg.CGContextSetAllowsAntialiasing.argtypes = [ctypes.c_void_p, ctypes.c_bool]
        _cg.CGContextSetAllowsAntialiasing.restype = None

        _cg.CGContextSetShouldSmoothFonts.argtypes = [ctypes.c_void_p, ctypes.c_bool]
        _cg.CGContextSetShouldSmoothFonts.restype = None

        _cg.CGPathCreateWithRect.argtypes = [CGRect, ctypes.c_void_p]
        _cg.CGPathCreateWithRect.restype = ctypes.c_void_p

        _cg.CGPathCreateWithRoundedRect.argtypes = [
            CGRect, CGFloat, CGFloat, ctypes.c_void_p,
        ]
        _cg.CGPathCreateWithRoundedRect.restype = ctypes.c_void_p

        _cg.CGImageGetWidth.argtypes = [ctypes.c_void_p]
        _cg.CGImageGetWidth.restype = ctypes.c_size_t

        _cg.CGImageGetHeight.argtypes = [ctypes.c_void_p]
        _cg.CGImageGetHeight.restype = ctypes.c_size_t

        # CoreText
        _ct.CTFontCreateWithName.argtypes = [ctypes.c_void_p, CGFloat, ctypes.c_void_p]
        _ct.CTFontCreateWithName.restype = ctypes.c_void_p

        _ct.CTFontCreateCopyWithSymbolicTraits.argtypes = [
            ctypes.c_void_p, CGFloat, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32,
        ]
        _ct.CTFontCreateCopyWithSymbolicTraits.restype = ctypes.c_void_p

        _ct.CTParagraphStyleCreate.argtypes = [
            ctypes.POINTER(CTParagraphStyleSetting), ctypes.c_size_t,
        ]
        _ct.CTParagraphStyleCreate.restype = ctypes.c_void_p

        _ct.CTFramesetterCreateWithAttributedString.argtypes = [ctypes.c_void_p]
        _ct.CTFramesetterCreateWithAttributedString.restype = ctypes.c_void_p

        _ct.CTFramesetterCreateFrame.argtypes = [
            ctypes.c_void_p, CFRange, ctypes.c_void_p, ctypes.c_void_p,
        ]
        _ct.CTFramesetterCreateFrame.restype = ctypes.c_void_p

        _ct.CTFrameDraw.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        _ct.CTFrameDraw.restype = None

        # ImageIO
        _iio.CGImageDestinationCreateWithURL.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p,
        ]
        _iio.CGImageDestinationCreateWithURL.restype = ctypes.c_void_p

        _iio.CGImageDestinationAddImage.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
        ]
        _iio.CGImageDestinationAddImage.restype = None

        _iio.CGImageDestinationFinalize.argtypes = [ctypes.c_void_p]
        _iio.CGImageDestinationFinalize.restype = ctypes.c_bool

        _iio.CGImageSourceCreateWithData.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        _iio.CGImageSourceCreateWithData.restype = ctypes.c_void_p

        _iio.CGImageSourceGetCount.argtypes = [ctypes.c_void_p]
        _iio.CGImageSourceGetCount.restype = ctypes.c_size_t

        _iio.CGImageSourceCopyPropertiesAtIndex.argtypes = [
            ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p,
        ]
        _iio.CGImageSourceCopyPropertiesAtIndex.restype = ctypes.c_void_p

        _iio.CGImageSourceCreateThumbnailAtIndex.argtypes = [
            ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p,
        ]
        _iio.CGImageSourceCreateThumbnailAtIndex.restype = ctypes.c_void_p

        # Global CoreFoundation / CoreText / CoreGraphics / ImageIO constants
        _K_CT_FONT_ATTR = ctypes.c_void_p.in_dll(_ct, "kCTFontAttributeName").value
        _K_CT_FG_COLOR_ATTR = ctypes.c_void_p.in_dll(_ct, "kCTForegroundColorAttributeName").value
        _K_CT_PARA_STYLE_ATTR = ctypes.c_void_p.in_dll(_ct, "kCTParagraphStyleAttributeName").value
        _K_CG_COLORSPACE_SRGB = ctypes.c_void_p.in_dll(_cg, "kCGColorSpaceSRGB").value

        _K_CF_BOOLEAN_TRUE = ctypes.c_void_p.in_dll(_cf, "kCFBooleanTrue").value
        _K_CF_BOOLEAN_FALSE = ctypes.c_void_p.in_dll(_cf, "kCFBooleanFalse").value
        _K_CF_TYPE_DICT_KEY_CBS = ctypes.addressof(
            ctypes.c_byte.in_dll(_cf, "kCFTypeDictionaryKeyCallBacks")
        )
        _K_CF_TYPE_DICT_VAL_CBS = ctypes.addressof(
            ctypes.c_byte.in_dll(_cf, "kCFTypeDictionaryValueCallBacks")
        )

        _K_CG_IMG_PROP_PIXEL_WIDTH = ctypes.c_void_p.in_dll(
            _iio, "kCGImagePropertyPixelWidth"
        ).value
        _K_CG_IMG_PROP_PIXEL_HEIGHT = ctypes.c_void_p.in_dll(
            _iio, "kCGImagePropertyPixelHeight"
        ).value
        _K_CG_IMG_SRC_THUMB_ALWAYS = ctypes.c_void_p.in_dll(
            _iio, "kCGImageSourceCreateThumbnailFromImageAlways"
        ).value
        _K_CG_IMG_SRC_THUMB_TRANSFORM = ctypes.c_void_p.in_dll(
            _iio, "kCGImageSourceCreateThumbnailWithTransform"
        ).value
        _K_CG_IMG_SRC_CACHE_IMMED = ctypes.c_void_p.in_dll(
            _iio, "kCGImageSourceShouldCacheImmediately"
        ).value
        _K_CG_IMG_SRC_THUMB_MAX_PX = ctypes.c_void_p.in_dll(
            _iio, "kCGImageSourceThumbnailMaxPixelSize"
        ).value

        if _K_CT_FONT_ATTR and _K_CT_FG_COLOR_ATTR and _K_CT_PARA_STYLE_ATTR:
            AVAILABLE = True
    except Exception:
        AVAILABLE = False


_init_frameworks()


def _require_available():
    if not AVAILABLE:
        raise RuntimeError("macOS CoreGraphics/CoreText/ImageIO frameworks are unavailable")


def _cf_release(*ptrs):
    for ptr in ptrs:
        if ptr:
            _cf.CFRelease(ptr)


def _cf_string(text):
    raw = text.encode("utf-8", "replace")
    return _cf.CFStringCreateWithBytes(None, raw, len(raw), _K_CF_STRING_ENCODING_UTF8, False)


def _cf_file_url(path):
    raw = os.fsencode(os.fspath(path))
    return _cf.CFURLCreateFromFileSystemRepresentation(None, raw, len(raw), False)


def _create_color_space():
    cs = None
    if _K_CG_COLORSPACE_SRGB:
        cs = _cg.CGColorSpaceCreateWithName(_K_CG_COLORSPACE_SRGB)
    if not cs:
        cs = _cg.CGColorSpaceCreateDeviceRGB()
    if not cs:
        raise RuntimeError("Could not create RGB color space")
    return cs


@contextlib.contextmanager
def _silence_stderr_fd():
    """Suppress native framework diagnostic noise on fd 2 during PDF open/draw."""
    with _STDERR_LOCK:
        saved = None
        devnull = None
        try:
            try:
                sys.stderr.flush()
            except Exception:
                pass
            saved = os.dup(2)
            devnull = os.open(os.devnull, os.O_WRONLY)
            os.dup2(devnull, 2)
        except OSError:
            if saved is not None:
                try:
                    os.close(saved)
                except OSError:
                    pass
                saved = None
            if devnull is not None:
                try:
                    os.close(devnull)
                except OSError:
                    pass
                devnull = None
        try:
            yield
        finally:
            if saved is not None:
                try:
                    os.dup2(saved, 2)
                except OSError:
                    pass
                try:
                    os.close(saved)
                except OSError:
                    pass
            if devnull is not None:
                try:
                    os.close(devnull)
                except OSError:
                    pass


def _write_cgimage_png(cg_image, out_png_path):
    url = None
    uti = None
    dest = None
    try:
        url = _cf_file_url(out_png_path)
        if not url:
            raise RuntimeError("Could not create output PNG URL")
        uti = _cf_string("public.png")
        if not uti:
            raise RuntimeError("Could not create PNG UTI string")
        dest = _iio.CGImageDestinationCreateWithURL(url, uti, 1, None)
        if not dest:
            raise RuntimeError("Could not create PNG image destination")
        _iio.CGImageDestinationAddImage(dest, cg_image, None)
        if not _iio.CGImageDestinationFinalize(dest):
            raise RuntimeError("Could not finalize PNG output")
    finally:
        _cf_release(dest, uti, url)


def _rect_is_valid(rect):
    return (
        math.isfinite(rect.origin.x)
        and math.isfinite(rect.origin.y)
        and math.isfinite(rect.size.width)
        and math.isfinite(rect.size.height)
        and rect.size.width > 0.0
        and rect.size.height > 0.0
    )


def _intersect_rects(a, b):
    x1 = max(a.origin.x, b.origin.x)
    y1 = max(a.origin.y, b.origin.y)
    x2 = min(a.origin.x + a.size.width, b.origin.x + b.size.width)
    y2 = min(a.origin.y + a.size.height, b.origin.y + b.size.height)
    if x2 <= x1 or y2 <= y1:
        return None
    return CGRect(CGPoint(x1, y1), CGSize(x2 - x1, y2 - y1))


# ---------------------------------------------------------------------------
# Pure CoreGraphics PDF Text Extraction Helpers (Encodings, AGL, ToUnicode)
# ---------------------------------------------------------------------------


def _build_winansi_table():
    table = []
    for code in range(256):
        try:
            table.append(bytes([code]).decode("cp1252"))
        except UnicodeDecodeError:
            table.append(chr(code))
    return tuple(table)


def _build_macroman_table():
    table = []
    for code in range(256):
        try:
            table.append(bytes([code]).decode("mac_roman"))
        except UnicodeDecodeError:
            table.append(chr(code))
    return tuple(table)


def _build_standard_encoding_table():
    table = [chr(i) if 0x20 <= i <= 0x7E else "" for i in range(256)]
    overrides = {
        0x27: "\u2019",
        0x60: "\u2018",
        0xA1: "\u00a1",
        0xA2: "\u00a2",
        0xA3: "\u00a3",
        0xA4: "\u2044",
        0xA5: "\u00a5",
        0xA6: "\u0192",
        0xA7: "\u00a7",
        0xA8: "\u00a4",
        0xA9: "'",
        0xAA: "\u201c",
        0xAB: "\u00ab",
        0xAC: "\u2039",
        0xAD: "\u203a",
        0xAE: "fi",
        0xAF: "fl",
        0xB1: "\u2013",
        0xB2: "\u2020",
        0xB3: "\u2021",
        0xB4: "\u00b7",
        0xB6: "\u00b6",
        0xB7: "\u2022",
        0xB8: "\u201a",
        0xB9: "\u201e",
        0xBA: "\u201d",
        0xBB: "\u00bb",
        0xBC: "\u2026",
        0xBD: "\u2030",
        0xBF: "\u00bf",
        0xC1: "`",
        0xC2: "\u00b4",
        0xC3: "\u02c6",
        0xC4: "\u02dc",
        0xC5: "\u00af",
        0xC6: "\u02d8",
        0xC7: "\u02d9",
        0xC8: "\u00a8",
        0xCA: "\u02da",
        0xCB: "\u00b8",
        0xCD: "\u02dd",
        0xCE: "\u02db",
        0xCF: "\u02c7",
        0xD0: "\u2014",
        0xE1: "\u00c6",
        0xE3: "\u00aa",
        0xE8: "\u0141",
        0xE9: "\u00d8",
        0xEA: "\u0152",
        0xEB: "\u00ba",
        0xF1: "\u00e6",
        0xF5: "\u0131",
        0xF8: "\u0142",
        0xF9: "\u00f8",
        0xFA: "\u0153",
        0xFB: "\u00df",
    }
    for code, ch in overrides.items():
        table[code] = ch
    return tuple(table)


def _build_pdfdoc_encoding_table():
    table = [chr(i) if (0x20 <= i <= 0x7E or 0xA1 <= i <= 0xFF) else "" for i in range(256)]
    overrides = {
        0x09: "\t",
        0x0A: "\n",
        0x0D: "\r",
        0x18: "\u02d8",
        0x19: "\u02c7",
        0x1A: "\u02c6",
        0x1B: "\u02d9",
        0x1C: "\u02dd",
        0x1D: "\u02db",
        0x1E: "\u02da",
        0x1F: "\u02dc",
        0x80: "\u2022",
        0x81: "\u2020",
        0x82: "\u2021",
        0x83: "\u2026",
        0x84: "\u2014",
        0x85: "\u2013",
        0x86: "\u0192",
        0x87: "\u2044",
        0x88: "\u2039",
        0x89: "\u203a",
        0x8A: "\u2212",
        0x8B: "\u2030",
        0x8C: "\u201e",
        0x8D: "\u201c",
        0x8E: "\u201d",
        0x8F: "\u2018",
        0x90: "\u2019",
        0x91: "\u201a",
        0x92: "\u2122",
        0x93: "fi",
        0x94: "fl",
        0x95: "\u0141",
        0x96: "\u0152",
        0x97: "\u0160",
        0x98: "\u0178",
        0x99: "\u017d",
        0x9A: "\u0131",
        0x9B: "\u0142",
        0x9C: "\u0153",
        0x9D: "\u0161",
        0x9E: "\u017e",
        0xA0: "\u20ac",
        0xAD: "",
    }
    for code, ch in overrides.items():
        table[code] = ch
    return tuple(table)


_WINANSI_TABLE = _build_winansi_table()
_MACROMAN_TABLE = _build_macroman_table()
_STANDARD_TABLE = _build_standard_encoding_table()
_PDFDOC_TABLE = _build_pdfdoc_encoding_table()

_NAMED_ENCODINGS = {
    "WinAnsiEncoding": _WINANSI_TABLE,
    "MacRomanEncoding": _MACROMAN_TABLE,
    "StandardEncoding": _STANDARD_TABLE,
    "PDFDocEncoding": _PDFDOC_TABLE,
}

_AGL_GLYPHS = {
    "space": " ",
    "nbspace": " ",
    "nonbreakingspace": " ",
    "exclam": "!",
    "quotedbl": '"',
    "numbersign": "#",
    "dollar": "$",
    "percent": "%",
    "ampersand": "&",
    "quotesingle": "'",
    "parenleft": "(",
    "parenright": ")",
    "asterisk": "*",
    "plus": "+",
    "comma": ",",
    "hyphen": "-",
    "sfthyphen": "-",
    "minus": "\u2212",
    "period": ".",
    "slash": "/",
    "zero": "0",
    "one": "1",
    "two": "2",
    "three": "3",
    "four": "4",
    "five": "5",
    "six": "6",
    "seven": "7",
    "eight": "8",
    "nine": "9",
    "colon": ":",
    "semicolon": ";",
    "less": "<",
    "equal": "=",
    "greater": ">",
    "question": "?",
    "at": "@",
    "bracketleft": "[",
    "backslash": "\\",
    "bracketright": "]",
    "asciicircum": "^",
    "underscore": "_",
    "grave": "`",
    "braceleft": "{",
    "bar": "|",
    "braceright": "}",
    "asciitilde": "~",
    # Ligatures
    "fi": "fi",
    "fl": "fl",
    "ff": "ff",
    "ffi": "ffi",
    "ffl": "ffl",
    "f_i": "fi",
    "f_l": "fl",
    "f_f": "ff",
    "f_f_i": "ffi",
    "f_f_l": "ffl",
    "st": "st",
    "ct": "ct",
    # Punctuation, quotes, dashes, symbols
    "endash": "\u2013",
    "emdash": "\u2014",
    "figuredash": "\u2012",
    "horizontalbar": "\u2015",
    "quoteleft": "\u2018",
    "quoteright": "\u2019",
    "quotedblleft": "\u201c",
    "quotedblright": "\u201d",
    "quotesinglbase": "\u201a",
    "quotedblbase": "\u201e",
    "guilsinglleft": "\u2039",
    "guilsinglright": "\u203a",
    "guillemotleft": "\u00ab",
    "guillemotright": "\u00bb",
    "bullet": "\u2022",
    "ellipsis": "\u2026",
    "dagger": "\u2020",
    "daggerdbl": "\u2021",
    "perthousand": "\u2030",
    "trademark": "\u2122",
    "copyright": "\u00a9",
    "registered": "\u00ae",
    "section": "\u00a7",
    "paragraph": "\u00b6",
    "degree": "\u00b0",
    "plusminus": "\u00b1",
    "multiply": "\u00d7",
    "divide": "\u00f7",
    "Euro": "\u20ac",
    "sterling": "\u00a3",
    "yen": "\u00a5",
    "cent": "\u00a2",
    "currency": "\u00a4",
    "florin": "\u0192",
    "brokenbar": "\u00a6",
    "logicalnot": "\u00ac",
    "macron": "\u00af",
    "acute": "\u00b4",
    "cedilla": "\u00b8",
    "dieresis": "\u00a8",
    "circumflex": "\u02c6",
    "tilde": "\u02dc",
    "periodcentered": "\u00b7",
    "fraction": "\u2044",
    "onequarter": "\u00bc",
    "onehalf": "\u00bd",
    "threequarters": "\u00be",
    "onesuperior": "\u00b9",
    "twosuperior": "\u00b2",
    "threesuperior": "\u00b3",
    "ordfeminine": "\u00aa",
    "ordmasculine": "\u00ba",
    "exclamdown": "\u00a1",
    "questiondown": "\u00bf",
    "mu": "\u00b5",
    "infinity": "\u221e",
    "lessequal": "\u2264",
    "greaterequal": "\u2265",
    "notequal": "\u2260",
    "approxequal": "\u2248",
    "summation": "\u2211",
    "product": "\u220f",
    "radical": "\u221a",
    "integral": "\u222b",
    "partialdiff": "\u2202",
    "Delta": "\u0394",
    "Omega": "\u03a9",
    "pi": "\u03c0",
    "arrowleft": "\u2190",
    "arrowup": "\u2191",
    "arrowright": "\u2192",
    "arrowdown": "\u2193",
    # Accented & extended Latin
    "Agrave": "\u00c0",
    "Aacute": "\u00c1",
    "Acircumflex": "\u00c2",
    "Atilde": "\u00c3",
    "Adieresis": "\u00c4",
    "Aring": "\u00c5",
    "AE": "\u00c6",
    "Ccedilla": "\u00c7",
    "Egrave": "\u00c8",
    "Eacute": "\u00c9",
    "Ecircumflex": "\u00ca",
    "Edieresis": "\u00cb",
    "Igrave": "\u00cc",
    "Iacute": "\u00cd",
    "Icircumflex": "\u00ce",
    "Idieresis": "\u00cf",
    "Eth": "\u00d0",
    "Ntilde": "\u00d1",
    "Ograve": "\u00d2",
    "Oacute": "\u00d3",
    "Ocircumflex": "\u00d4",
    "Otilde": "\u00d5",
    "Odieresis": "\u00d6",
    "Oslash": "\u00d8",
    "Ugrave": "\u00d9",
    "Uacute": "\u00da",
    "Ucircumflex": "\u00db",
    "Udieresis": "\u00dc",
    "Yacute": "\u00dd",
    "Thorn": "\u00de",
    "germandbls": "\u00df",
    "agrave": "\u00e0",
    "aacute": "\u00e1",
    "acircumflex": "\u00e2",
    "atilde": "\u00e3",
    "adieresis": "\u00e4",
    "aring": "\u00e5",
    "ae": "\u00e6",
    "ccedilla": "\u00e7",
    "egrave": "\u00e8",
    "eacute": "\u00e9",
    "ecircumflex": "\u00ea",
    "edieresis": "\u00eb",
    "igrave": "\u00ec",
    "iacute": "\u00ed",
    "icircumflex": "\u00ee",
    "idieresis": "\u00ef",
    "eth": "\u00f0",
    "ntilde": "\u00f1",
    "ograve": "\u00f2",
    "oacute": "\u00f3",
    "ocircumflex": "\u00f4",
    "otilde": "\u00f5",
    "odieresis": "\u00f6",
    "oslash": "\u00f8",
    "ugrave": "\u00f9",
    "uacute": "\u00fa",
    "ucircumflex": "\u00fb",
    "udieresis": "\u00fc",
    "yacute": "\u00fd",
    "thorn": "\u00fe",
    "ydieresis": "\u00ff",
    "OE": "\u0152",
    "oe": "\u0153",
    "Scaron": "\u0160",
    "scaron": "\u0161",
    "Ydieresis": "\u0178",
    "Zcaron": "\u017d",
    "zcaron": "\u017e",
    "Lslash": "\u0141",
    "lslash": "\u0142",
    "dotlessi": "\u0131",
}

_RE_CMAP_COMMENT = re.compile(r"%[^\r\n]*")
_RE_CODESPACE_BLOCK = re.compile(r"begincodespacerange\b(.*?)\bendcodespacerange", re.S)
_RE_BFCHAR_BLOCK = re.compile(r"beginbfchar\b(.*?)\bendbfchar", re.S)
_RE_BFRANGE_BLOCK = re.compile(r"beginbfrange\b(.*?)\bendbfrange", re.S)
_RE_CMAP_TOKEN = re.compile(r"<([0-9A-Fa-f\s]*)>|(\[)|(\])")
_RE_UNI_GLYPH = re.compile(r"^uni([0-9A-Fa-f]{4}(?:[0-9A-Fa-f]{4})*)$")
_RE_U_GLYPH = re.compile(r"^u([0-9A-Fa-f]{4,6})$")


def _glyph_name_to_unicode(glyph_name):
    if not glyph_name or glyph_name == ".notdef":
        return ""
    if glyph_name in _AGL_GLYPHS:
        return _AGL_GLYPHS[glyph_name]
    base = glyph_name.split(".", 1)[0]
    if base in _AGL_GLYPHS:
        return _AGL_GLYPHS[base]
    if len(base) == 1 and base.isascii() and base.isprintable():
        return base
    m_uni = _RE_UNI_GLYPH.match(base)
    if m_uni:
        try:
            return bytes.fromhex(m_uni.group(1)).decode("utf-16-be", "replace")
        except ValueError:
            return ""
    m_u = _RE_U_GLYPH.match(base)
    if m_u:
        try:
            cp = int(m_u.group(1), 16)
            if 0 <= cp <= 0x10FFFF and not (0xD800 <= cp <= 0xDFFF):
                return chr(cp)
        except ValueError:
            return ""
    if "_" in base:
        parts = [_glyph_name_to_unicode(p) for p in base.split("_") if p]
        if any(parts):
            return "".join(parts)
    return ""


def _decode_cmap_utf16be(hex_str):
    h = "".join(hex_str.split())
    if not h:
        return ""
    if len(h) == 2:
        try:
            return chr(int(h, 16))
        except ValueError:
            return ""
    if len(h) % 2 == 1:
        h = h + "0"
    try:
        raw = bytes.fromhex(h)
    except ValueError:
        return ""
    if len(raw) % 2 == 1:
        raw = b"\x00" + raw
    return raw.decode("utf-16-be", "replace")


def _parse_tounicode_cmap(data_bytes):
    """Parse a PDF /ToUnicode CMap stream into (codespaces, mapping, code_lengths)."""
    if not data_bytes:
        return ([], {}, [])
    text = data_bytes[:_MAX_CMAP_BYTES].decode("latin-1", "replace")
    text = _RE_CMAP_COMMENT.sub("", text)

    codespaces = []
    for block in _RE_CODESPACE_BLOCK.findall(text):
        hexes = ["".join(m.group(1).split()) for m in _RE_CMAP_TOKEN.finditer(block) if m.group(1) is not None]
        for idx in range(0, len(hexes) - 1, 2):
            lo_h, hi_h = hexes[idx], hexes[idx + 1]
            if not lo_h or not hi_h:
                continue
            code_len = max(1, (len(lo_h) + 1) // 2)
            try:
                lo_v = int(lo_h, 16)
                hi_v = int(hi_h, 16)
            except ValueError:
                continue
            if lo_v <= hi_v:
                codespaces.append((code_len, lo_v, hi_v))
    codespaces.sort(key=lambda item: item[0])

    mapping = {}
    observed_lens = set()

    for block in _RE_BFCHAR_BLOCK.findall(text):
        hexes = ["".join(m.group(1).split()) for m in _RE_CMAP_TOKEN.finditer(block) if m.group(1) is not None]
        for idx in range(0, len(hexes) - 1, 2):
            src_h, dst_h = hexes[idx], hexes[idx + 1]
            if not src_h or not dst_h:
                continue
            code_len = max(1, (len(src_h) + 1) // 2)
            try:
                src_v = int(src_h, 16)
            except ValueError:
                continue
            dst_s = _decode_cmap_utf16be(dst_h)
            if dst_s:
                mapping[(code_len, src_v)] = dst_s
                observed_lens.add(code_len)

    for block in _RE_BFRANGE_BLOCK.findall(text):
        tokens = []
        for m in _RE_CMAP_TOKEN.finditer(block):
            if m.group(1) is not None:
                tokens.append(("hex", "".join(m.group(1).split())))
            elif m.group(2) is not None:
                tokens.append(("[", "["))
            elif m.group(3) is not None:
                tokens.append(("]", "]"))

        pos = 0
        n_tok = len(tokens)
        while pos + 2 < n_tok:
            t1, v1 = tokens[pos]
            t2, v2 = tokens[pos + 1]
            if t1 != "hex" or t2 != "hex":
                pos += 1
                continue
            pos += 2
            if not v1 or not v2:
                continue
            code_len = max(1, (len(v1) + 1) // 2)
            try:
                start_v = int(v1, 16)
                end_v = int(v2, 16)
            except ValueError:
                continue
            if end_v < start_v:
                continue

            t3, v3 = tokens[pos]
            if t3 == "[":
                pos += 1
                offset = 0
                while pos < n_tok and tokens[pos][0] != "]":
                    tk, tv = tokens[pos]
                    pos += 1
                    if tk == "hex" and start_v + offset <= end_v and offset < _MAX_BFRANGE_SPAN:
                        dst_s = _decode_cmap_utf16be(tv)
                        if dst_s:
                            mapping[(code_len, start_v + offset)] = dst_s
                            observed_lens.add(code_len)
                        offset += 1
                if pos < n_tok and tokens[pos][0] == "]":
                    pos += 1
            elif t3 == "hex":
                pos += 1
                span = min(end_v - start_v + 1, _MAX_BFRANGE_SPAN)
                base_str = _decode_cmap_utf16be(v3)
                if not base_str:
                    continue
                if len(base_str) == 1:
                    base_cp = ord(base_str)
                    for i in range(span):
                        cp = base_cp + i
                        if 0 <= cp <= 0x10FFFF and not (0xD800 <= cp <= 0xDFFF):
                            mapping[(code_len, start_v + i)] = chr(cp)
                    observed_lens.add(code_len)
                else:
                    prefix = base_str[:-1]
                    last_cp = ord(base_str[-1])
                    for i in range(span):
                        cp = last_cp + i
                        if 0 <= cp <= 0x10FFFF and not (0xD800 <= cp <= 0xDFFF):
                            mapping[(code_len, start_v + i)] = prefix + chr(cp)
                    observed_lens.add(code_len)

    code_lengths = sorted(observed_lens, reverse=True)
    return (codespaces, mapping, code_lengths)


class _PdfFontInfo(object):
    __slots__ = ("codespaces", "tounicode", "code_lengths", "encoding_table", "is_identity_2byte")

    def __init__(self, codespaces, tounicode, code_lengths, encoding_table, is_identity_2byte=False):
        self.codespaces = codespaces
        self.tounicode = tounicode
        self.code_lengths = code_lengths
        self.encoding_table = encoding_table
        self.is_identity_2byte = is_identity_2byte

    def decode(self, raw):
        if not raw:
            return ""
        # UTF-16BE with explicit BOM
        if len(raw) >= 2 and raw[0] == 0xFE and raw[1] == 0xFF and not self.tounicode:
            body = raw[2:]
            if len(body) % 2 == 1:
                body = body[:-1]
            return body.decode("utf-16-be", "replace")

        if self.tounicode:
            out = []
            i = 0
            n = len(raw)
            tmap = self.tounicode
            cspaces = self.codespaces
            clens = self.code_lengths
            enc = self.encoding_table

            while i < n:
                matched = False
                if cspaces:
                    for clen, lo_v, hi_v in cspaces:
                        if i + clen <= n:
                            val = int.from_bytes(raw[i : i + clen], "big")
                            if lo_v <= val <= hi_v:
                                mapped = tmap.get((clen, val))
                                if mapped is not None:
                                    out.append(mapped)
                                elif clen == 1:
                                    out.append(enc[raw[i]])
                                i += clen
                                matched = True
                                break
                    if matched:
                        continue

                for clen in clens:
                    if i + clen <= n:
                        val = int.from_bytes(raw[i : i + clen], "big")
                        mapped = tmap.get((clen, val))
                        if mapped is not None:
                            out.append(mapped)
                            i += clen
                            matched = True
                            break
                if matched:
                    continue

                if self.is_identity_2byte and i + 2 <= n:
                    val = (raw[i] << 8) | raw[i + 1]
                    if 0x20 <= val <= 0x7E:
                        out.append(chr(val))
                    i += 2
                else:
                    out.append(enc[raw[i]])
                    i += 1
            return "".join(out)

        if self.is_identity_2byte and len(raw) >= 2 and len(raw) % 2 == 0:
            if all(raw[k] == 0 and 0x09 <= raw[k + 1] <= 0x7E for k in range(0, len(raw), 2)):
                return raw.decode("utf-16-be", "replace")

        enc = self.encoding_table
        return "".join(enc[b] for b in raw)


_DEFAULT_FONT_INFO = _PdfFontInfo([], {}, [], _WINANSI_TABLE, False)


def _cgpdf_stream_bytes(stream_ref):
    if not stream_ref:
        return b""
    fmt = ctypes.c_int(0)
    cf_data = _cg.CGPDFStreamCopyData(stream_ref, ctypes.byref(fmt))
    if not cf_data:
        return b""
    try:
        length = int(_cf.CFDataGetLength(cf_data))
        if length <= 0:
            return b""
        if length > _MAX_CMAP_BYTES:
            length = _MAX_CMAP_BYTES
        ptr = _cf.CFDataGetBytePtr(cf_data)
        if not ptr:
            return b""
        return ctypes.string_at(ptr, length)
    finally:
        _cf_release(cf_data)


def _parse_font_dict(font_dict):
    if not font_dict:
        return _DEFAULT_FONT_INFO

    codespaces = []
    tounicode = {}
    code_lengths = []
    tounicode_stream = ctypes.c_void_p(0)
    if _cg.CGPDFDictionaryGetStream(font_dict, b"ToUnicode", ctypes.byref(tounicode_stream)):
        if tounicode_stream.value:
            cmap_bytes = _cgpdf_stream_bytes(tounicode_stream.value)
            codespaces, tounicode, code_lengths = _parse_tounicode_cmap(cmap_bytes)

    enc_table = _WINANSI_TABLE
    is_identity_2byte = False

    enc_obj = ctypes.c_void_p(0)
    if _cg.CGPDFDictionaryGetObject(font_dict, b"Encoding", ctypes.byref(enc_obj)) and enc_obj.value:
        obj_type = int(_cg.CGPDFObjectGetType(enc_obj.value))
        if obj_type == _K_CG_PDF_OBJECT_TYPE_NAME:
            c_name = ctypes.c_char_p(None)
            if _cg.CGPDFObjectGetValue(enc_obj.value, _K_CG_PDF_OBJECT_TYPE_NAME, ctypes.byref(c_name)):
                if c_name.value:
                    enc_name = c_name.value.decode("latin-1", "replace")
                    if enc_name in _NAMED_ENCODINGS:
                        enc_table = _NAMED_ENCODINGS[enc_name]
                    elif enc_name in ("Identity-H", "Identity-V"):
                        is_identity_2byte = True
        elif obj_type == _K_CG_PDF_OBJECT_TYPE_DICTIONARY:
            enc_dict = ctypes.c_void_p(0)
            if _cg.CGPDFObjectGetValue(enc_obj.value, _K_CG_PDF_OBJECT_TYPE_DICTIONARY, ctypes.byref(enc_dict)):
                if enc_dict.value:
                    base_name = ctypes.c_char_p(None)
                    base_tbl = _WINANSI_TABLE
                    if _cg.CGPDFDictionaryGetName(enc_dict.value, b"BaseEncoding", ctypes.byref(base_name)):
                        if base_name.value:
                            bname = base_name.value.decode("latin-1", "replace")
                            if bname in _NAMED_ENCODINGS:
                                base_tbl = _NAMED_ENCODINGS[bname]
                    mutable_tbl = list(base_tbl)
                    diff_arr = ctypes.c_void_p(0)
                    if _cg.CGPDFDictionaryGetArray(enc_dict.value, b"Differences", ctypes.byref(diff_arr)):
                        if diff_arr.value:
                            count = int(_cg.CGPDFArrayGetCount(diff_arr.value))
                            code = 0
                            for idx in range(min(count, 1024)):
                                item_obj = ctypes.c_void_p(0)
                                if not _cg.CGPDFArrayGetObject(diff_arr.value, idx, ctypes.byref(item_obj)):
                                    continue
                                if not item_obj.value:
                                    continue
                                itype = int(_cg.CGPDFObjectGetType(item_obj.value))
                                if itype == _K_CG_PDF_OBJECT_TYPE_INTEGER:
                                    ival = CGPDFInteger(0)
                                    if _cg.CGPDFObjectGetValue(
                                        item_obj.value, _K_CG_PDF_OBJECT_TYPE_INTEGER, ctypes.byref(ival)
                                    ):
                                        code = int(ival.value)
                                elif itype == _K_CG_PDF_OBJECT_TYPE_NAME:
                                    gname = ctypes.c_char_p(None)
                                    if _cg.CGPDFObjectGetValue(
                                        item_obj.value, _K_CG_PDF_OBJECT_TYPE_NAME, ctypes.byref(gname)
                                    ):
                                        if 0 <= code < 256 and gname.value:
                                            ch = _glyph_name_to_unicode(
                                                gname.value.decode("latin-1", "replace")
                                            )
                                            if ch:
                                                mutable_tbl[code] = ch
                                        code += 1
                    enc_table = tuple(mutable_tbl)

    return _PdfFontInfo(codespaces, tounicode, code_lengths, enc_table, is_identity_2byte)


def _mat_mul(m1, m2):
    a1, b1, c1, d1, e1, f1 = m1
    a2, b2, c2, d2, e2, f2 = m2
    return [
        a1 * a2 + b1 * c2,
        a1 * b2 + b1 * d2,
        c1 * a2 + d1 * c2,
        c1 * b2 + d1 * d2,
        e1 * a2 + f1 * c2 + e2,
        e1 * b2 + f1 * d2 + f2,
    ]


def _mat_pt(m, x, y):
    return (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])


def _cgpdf_string_bytes(pdf_str_ref):
    if not pdf_str_ref:
        return b""
    length = int(_cg.CGPDFStringGetLength(pdf_str_ref))
    if length <= 0:
        return b""
    ptr = _cg.CGPDFStringGetBytePtr(pdf_str_ref)
    if not ptr:
        return b""
    return ctypes.string_at(ptr, length)


def _find_page_resources(page_dict):
    """Locate /Resources on a page dictionary or inherited from /Parent nodes."""
    cur = page_dict
    visited = set()
    for _ in range(32):
        if not cur or cur in visited:
            return None
        visited.add(cur)
        res_dict = ctypes.c_void_p(0)
        if _cg.CGPDFDictionaryGetDictionary(cur, b"Resources", ctypes.byref(res_dict)) and res_dict.value:
            return res_dict.value
        parent = ctypes.c_void_p(0)
        if not _cg.CGPDFDictionaryGetDictionary(cur, b"Parent", ctypes.byref(parent)) or not parent.value:
            return None
        cur = parent.value
    return None


class _PdfTextExtractor(object):
    def __init__(self, page_res_dict):
        self.res_stack = [page_res_dict] if page_res_dict else []
        self.font_cache = {}
        self.parts = []
        self.total_chars = 0
        self.last_char = ""
        self.op_count = 0

        self.gstate_stack = []
        self.ctm = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
        self.cur_font = _DEFAULT_FONT_INFO
        self.font_size = 12.0
        self.leading = 0.0

        self.in_text = False
        self.block_has_text = False
        self.tm = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
        self.tlm = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
        self.last_x = None
        self.last_y = None

        self.xobj_depth = 0
        self.active_xobjects = set()
        self.op_table = None
        self.stream_stack = []

    def _hit_limit(self):
        self.op_count += 1
        return self.op_count > _MAX_PDF_OPERATORS or self.total_chars >= MAX_TEXT_CHARS

    def _effective_size(self):
        tm_scale = math.hypot(self.tm[0], self.tm[1])
        if tm_scale < 1e-6:
            tm_scale = math.hypot(self.tm[2], self.tm[3])
        if tm_scale < 1e-6:
            tm_scale = 1.0
        ctm_scale = math.hypot(self.ctm[0], self.ctm[1])
        if ctm_scale < 1e-6:
            ctm_scale = math.hypot(self.ctm[2], self.ctm[3])
        if ctm_scale < 1e-6:
            ctm_scale = 1.0
        base = abs(self.font_size) if abs(self.font_size) > 1e-6 else 12.0
        return max(1.0, base * tm_scale * ctm_scale)

    def _append(self, text):
        if not text or self.total_chars >= MAX_TEXT_CHARS:
            return
        remaining = MAX_TEXT_CHARS - self.total_chars
        if len(text) > remaining:
            text = text[:remaining]
        self.parts.append(text)
        self.total_chars += len(text)
        self.last_char = text[-1]

    def _append_space(self):
        if self.last_char and self.last_char not in (" ", "\t", "\n", "\r"):
            self._append(" ")

    def _append_newline(self):
        if self.last_char and self.last_char != "\n":
            self._append("\n")

    def _resolve_font(self, font_name_bytes):
        if not font_name_bytes:
            return _DEFAULT_FONT_INFO
        for res_dict in reversed(self.res_stack):
            if not res_dict:
                continue
            fonts_dict = ctypes.c_void_p(0)
            if not _cg.CGPDFDictionaryGetDictionary(res_dict, b"Font", ctypes.byref(fonts_dict)):
                continue
            if not fonts_dict.value:
                continue
            cache_key = (fonts_dict.value, font_name_bytes)
            cached = self.font_cache.get(cache_key)
            if cached is not None:
                return cached
            font_dict = ctypes.c_void_p(0)
            if _cg.CGPDFDictionaryGetDictionary(fonts_dict.value, font_name_bytes, ctypes.byref(font_dict)):
                if font_dict.value:
                    info = _parse_font_dict(font_dict.value)
                    self.font_cache[cache_key] = info
                    return info
        return _DEFAULT_FONT_INFO

    def _resolve_xobject(self, xobj_name_bytes):
        if not xobj_name_bytes:
            return None
        for res_dict in reversed(self.res_stack):
            if not res_dict:
                continue
            xobjs_dict = ctypes.c_void_p(0)
            if not _cg.CGPDFDictionaryGetDictionary(res_dict, b"XObject", ctypes.byref(xobjs_dict)):
                continue
            if not xobjs_dict.value:
                continue
            stream_ref = ctypes.c_void_p(0)
            if _cg.CGPDFDictionaryGetStream(xobjs_dict.value, xobj_name_bytes, ctypes.byref(stream_ref)):
                if stream_ref.value:
                    return stream_ref.value
        return None

    def _position_changed(self, force_newline=False):
        dx, dy = _mat_pt(self.ctm, self.tm[4], self.tm[5])
        eff = self._effective_size()
        if self.block_has_text or self.last_y is not None:
            if force_newline:
                if self.block_has_text:
                    self._append_newline()
            elif self.last_y is not None and abs(dy - self.last_y) > max(1.0, 0.35 * eff):
                self._append_newline()
            elif self.last_x is not None and (dx - self.last_x) > max(1.0, 0.25 * eff):
                self._append_space()
        self.last_x = dx
        self.last_y = dy

    def _emit_pdf_string(self, pdf_str_ref):
        raw = _cgpdf_string_bytes(pdf_str_ref)
        if not raw:
            return
        decoded = self.cur_font.decode(raw)
        if not decoded:
            return
        dx, dy = _mat_pt(self.ctm, self.tm[4], self.tm[5])
        if self.last_x is None or self.last_y is None:
            self.last_x = dx
            self.last_y = dy
        self._append(decoded)
        self.block_has_text = True
        eff = self._effective_size()
        self.last_x += len(decoded) * 0.5 * eff

    def _pop_numbers(self, scanner, count):
        nums = [0.0] * count
        for idx in range(count - 1, -1, -1):
            val = CGPDFReal(0.0)
            if not _cg.CGPDFScannerPopNumber(scanner, ctypes.byref(val)):
                return None
            fval = float(val.value)
            if not math.isfinite(fval):
                return None
            nums[idx] = fval
        return nums

    def on_q(self, scanner, info):
        if self._hit_limit():
            return
        if len(self.gstate_stack) < _MAX_GSTATE_DEPTH:
            self.gstate_stack.append((list(self.ctm), self.cur_font, self.font_size, self.leading))

    def on_Q(self, scanner, info):
        if self._hit_limit():
            return
        if self.gstate_stack:
            self.ctm, self.cur_font, self.font_size, self.leading = self.gstate_stack.pop()

    def on_cm(self, scanner, info):
        if self._hit_limit():
            return
        nums = self._pop_numbers(scanner, 6)
        if nums is not None:
            self.ctm = _mat_mul(nums, self.ctm)

    def on_BT(self, scanner, info):
        if self._hit_limit():
            return
        self.in_text = True
        self.block_has_text = False
        self.tm = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
        self.tlm = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]

    def on_ET(self, scanner, info):
        if self._hit_limit():
            return
        if self.block_has_text:
            self._append_newline()
        self.in_text = False
        self.block_has_text = False

    def on_Tf(self, scanner, info):
        if self._hit_limit():
            return
        size = CGPDFReal(0.0)
        if not _cg.CGPDFScannerPopNumber(scanner, ctypes.byref(size)):
            return
        fname = ctypes.c_char_p(None)
        if not _cg.CGPDFScannerPopName(scanner, ctypes.byref(fname)):
            return
        fval = float(size.value)
        if math.isfinite(fval):
            self.font_size = fval
        if fname.value:
            self.cur_font = self._resolve_font(fname.value)

    def on_TL(self, scanner, info):
        if self._hit_limit():
            return
        val = CGPDFReal(0.0)
        if _cg.CGPDFScannerPopNumber(scanner, ctypes.byref(val)):
            fval = float(val.value)
            if math.isfinite(fval):
                self.leading = fval

    def _apply_td(self, tx, ty):
        self.tlm = _mat_mul([1.0, 0.0, 0.0, 1.0, tx, ty], self.tlm)
        self.tm = list(self.tlm)
        base_fs = abs(self.font_size) if abs(self.font_size) > 1e-6 else 12.0
        vertical_shift = abs(ty) > max(0.2, 0.35 * base_fs)
        self._position_changed(force_newline=vertical_shift)

    def on_Td(self, scanner, info):
        if self._hit_limit():
            return
        nums = self._pop_numbers(scanner, 2)
        if nums is not None:
            self._apply_td(nums[0], nums[1])

    def on_TD(self, scanner, info):
        if self._hit_limit():
            return
        nums = self._pop_numbers(scanner, 2)
        if nums is not None:
            self.leading = -nums[1]
            self._apply_td(nums[0], nums[1])

    def on_Tm(self, scanner, info):
        if self._hit_limit():
            return
        nums = self._pop_numbers(scanner, 6)
        if nums is not None:
            self.tlm = list(nums)
            self.tm = list(nums)
            self._position_changed(force_newline=False)

    def on_Tstar(self, scanner, info):
        if self._hit_limit():
            return
        self.tlm = _mat_mul([1.0, 0.0, 0.0, 1.0, 0.0, -self.leading], self.tlm)
        self.tm = list(self.tlm)
        self._position_changed(force_newline=True)

    def on_Tj(self, scanner, info):
        if self._hit_limit():
            return
        pdf_str = ctypes.c_void_p(0)
        if _cg.CGPDFScannerPopString(scanner, ctypes.byref(pdf_str)) and pdf_str.value:
            self._emit_pdf_string(pdf_str.value)

    def on_TJ(self, scanner, info):
        if self._hit_limit():
            return
        arr = ctypes.c_void_p(0)
        if not _cg.CGPDFScannerPopArray(scanner, ctypes.byref(arr)) or not arr.value:
            return
        count = int(_cg.CGPDFArrayGetCount(arr.value))
        eff = self._effective_size()
        for idx in range(count):
            if self.total_chars >= MAX_TEXT_CHARS:
                break
            obj = ctypes.c_void_p(0)
            if not _cg.CGPDFArrayGetObject(arr.value, idx, ctypes.byref(obj)) or not obj.value:
                continue
            otype = int(_cg.CGPDFObjectGetType(obj.value))
            if otype == _K_CG_PDF_OBJECT_TYPE_STRING:
                pdf_str = ctypes.c_void_p(0)
                if _cg.CGPDFObjectGetValue(obj.value, _K_CG_PDF_OBJECT_TYPE_STRING, ctypes.byref(pdf_str)):
                    if pdf_str.value:
                        self._emit_pdf_string(pdf_str.value)
            elif otype in (_K_CG_PDF_OBJECT_TYPE_INTEGER, _K_CG_PDF_OBJECT_TYPE_REAL):
                num = CGPDFReal(0.0)
                if _cg.CGPDFArrayGetNumber(arr.value, idx, ctypes.byref(num)):
                    fval = float(num.value)
                    if math.isfinite(fval):
                        if fval < -120.0:
                            self._append_space()
                        if self.last_x is not None:
                            self.last_x += (-fval / 1000.0) * eff

    def on_quote(self, scanner, info):
        if self._hit_limit():
            return
        pdf_str = ctypes.c_void_p(0)
        if _cg.CGPDFScannerPopString(scanner, ctypes.byref(pdf_str)) and pdf_str.value:
            self.tlm = _mat_mul([1.0, 0.0, 0.0, 1.0, 0.0, -self.leading], self.tlm)
            self.tm = list(self.tlm)
            self._position_changed(force_newline=True)
            self._emit_pdf_string(pdf_str.value)

    def on_dquote(self, scanner, info):
        if self._hit_limit():
            return
        pdf_str = ctypes.c_void_p(0)
        if not _cg.CGPDFScannerPopString(scanner, ctypes.byref(pdf_str)):
            return
        # Pop ac and aw operands from stack
        self._pop_numbers(scanner, 2)
        if pdf_str.value:
            self.tlm = _mat_mul([1.0, 0.0, 0.0, 1.0, 0.0, -self.leading], self.tlm)
            self.tm = list(self.tlm)
            self._position_changed(force_newline=True)
            self._emit_pdf_string(pdf_str.value)

    def on_Do(self, scanner, info):
        if self._hit_limit():
            return
        if self.xobj_depth >= _MAX_XOBJECT_DEPTH:
            return
        xname = ctypes.c_char_p(None)
        if not _cg.CGPDFScannerPopName(scanner, ctypes.byref(xname)) or not xname.value:
            return
        stream_ref = self._resolve_xobject(xname.value)
        if not stream_ref or stream_ref in self.active_xobjects:
            return
        stream_dict = _cg.CGPDFStreamGetDictionary(stream_ref)
        if not stream_dict:
            return
        subtype = ctypes.c_char_p(None)
        if not _cg.CGPDFDictionaryGetName(stream_dict, b"Subtype", ctypes.byref(subtype)):
            return
        if subtype.value != b"Form":
            return

        form_res = ctypes.c_void_p(0)
        has_form_res = bool(
            _cg.CGPDFDictionaryGetDictionary(stream_dict, b"Resources", ctypes.byref(form_res))
            and form_res.value
        )

        # Save gstate and apply Form /Matrix if present
        saved_state = (list(self.ctm), self.cur_font, self.font_size, self.leading)
        mat_arr = ctypes.c_void_p(0)
        if _cg.CGPDFDictionaryGetArray(stream_dict, b"Matrix", ctypes.byref(mat_arr)) and mat_arr.value:
            if int(_cg.CGPDFArrayGetCount(mat_arr.value)) >= 6:
                fmat = []
                for idx in range(6):
                    nval = CGPDFReal(0.0)
                    if _cg.CGPDFArrayGetNumber(mat_arr.value, idx, ctypes.byref(nval)):
                        fv = float(nval.value)
                        fmat.append(fv if math.isfinite(fv) else (1.0 if idx in (0, 3) else 0.0))
                if len(fmat) == 6:
                    self.ctm = _mat_mul(fmat, self.ctm)

        parent_cs = self.stream_stack[-1] if self.stream_stack else None
        sub_cs = None
        sub_scanner = None
        self.active_xobjects.add(stream_ref)
        self.xobj_depth += 1
        if has_form_res:
            self.res_stack.append(form_res.value)
        try:
            sub_cs = _cg.CGPDFContentStreamCreateWithStream(
                stream_ref,
                form_res.value if has_form_res else None,
                parent_cs,
            )
            if sub_cs:
                self.stream_stack.append(sub_cs)
                try:
                    sub_scanner = _cg.CGPDFScannerCreate(sub_cs, self.op_table, None)
                    if sub_scanner:
                        _cg.CGPDFScannerScan(sub_scanner)
                finally:
                    self.stream_stack.pop()
        finally:
            if sub_scanner:
                _cg.CGPDFScannerRelease(sub_scanner)
            if sub_cs:
                _cg.CGPDFContentStreamRelease(sub_cs)
            if has_form_res:
                self.res_stack.pop()
            self.xobj_depth -= 1
            self.active_xobjects.discard(stream_ref)
            self.ctm, self.cur_font, self.font_size, self.leading = saved_state

    def result_text(self):
        if not self.parts:
            return ""
        raw = "".join(self.parts)
        lines = [line.rstrip(" \t") for line in raw.splitlines()]
        return "\n".join(lines).strip()


def _extract_page_text_cg(page):
    page_dict = _cg.CGPDFPageGetDictionary(page)
    page_res = _find_page_resources(page_dict) if page_dict else None
    extractor = _PdfTextExtractor(page_res)

    op_table = None
    content_stream = None
    scanner = None
    keep_callbacks = []

    def _wrap(method):
        def _cb(scn, info):
            try:
                method(scn, info)
            except Exception:
                pass
        cb = _CGPDFOperatorCallback(_cb)
        keep_callbacks.append(cb)
        return cb

    try:
        op_table = _cg.CGPDFOperatorTableCreate()
        if not op_table:
            return ""
        extractor.op_table = op_table

        operators = (
            (b"q", extractor.on_q),
            (b"Q", extractor.on_Q),
            (b"cm", extractor.on_cm),
            (b"BT", extractor.on_BT),
            (b"ET", extractor.on_ET),
            (b"Tf", extractor.on_Tf),
            (b"TL", extractor.on_TL),
            (b"Td", extractor.on_Td),
            (b"TD", extractor.on_TD),
            (b"Tm", extractor.on_Tm),
            (b"T*", extractor.on_Tstar),
            (b"Tj", extractor.on_Tj),
            (b"TJ", extractor.on_TJ),
            (b"'", extractor.on_quote),
            (b'"', extractor.on_dquote),
            (b"Do", extractor.on_Do),
        )
        for op_name, handler in operators:
            _cg.CGPDFOperatorTableSetCallback(op_table, op_name, _wrap(handler))

        content_stream = _cg.CGPDFContentStreamCreateWithPage(page)
        if not content_stream:
            return ""
        extractor.stream_stack.append(content_stream)
        scanner = _cg.CGPDFScannerCreate(content_stream, op_table, None)
        if not scanner:
            return ""
        with _silence_stderr_fd():
            _cg.CGPDFScannerScan(scanner)
        return extractor.result_text()
    finally:
        if scanner:
            _cg.CGPDFScannerRelease(scanner)
        if content_stream:
            _cg.CGPDFContentStreamRelease(content_stream)
        if op_table:
            _cg.CGPDFOperatorTableRelease(op_table)
        keep_callbacks.clear()


# ---------------------------------------------------------------------------
# PDF APIs (100% Pure CoreGraphics + ImageIO)
# ---------------------------------------------------------------------------


def _open_cgpdf_doc(source_path):
    url = _cf_file_url(source_path)
    if not url:
        raise ValueError("damaged")
    doc = None
    try:
        with _silence_stderr_fd():
            doc = _cg.CGPDFDocumentCreateWithURL(url)
        if not doc:
            raise ValueError("damaged")
        if _cg.CGPDFDocumentIsEncrypted(doc) and not _cg.CGPDFDocumentIsUnlocked(doc):
            raise PermissionError("password")
        out_doc = doc
        doc = None
        return out_doc
    finally:
        if doc:
            _cg.CGPDFDocumentRelease(doc)
        _cf_release(url)


def pdf_page_count(source_path):
    """Return the page count of a local PDF using CoreGraphics."""
    _require_available()
    doc = None
    try:
        doc = _open_cgpdf_doc(source_path)
        return int(_cg.CGPDFDocumentGetNumberOfPages(doc))
    finally:
        if doc:
            _cg.CGPDFDocumentRelease(doc)


def render_pdf_page_to_png(source_path, page_number, out_png_path, max_pixels=2048):
    """Render a 1-based PDF page to a PNG using CoreGraphics + ImageIO."""
    _require_available()
    doc = None
    color_space = None
    ctx = None
    cg_image = None
    try:
        doc = _open_cgpdf_doc(source_path)
        total = int(_cg.CGPDFDocumentGetNumberOfPages(doc))
        if total <= 0:
            raise ValueError("damaged")
        page_num = int(page_number)
        if page_num < 1 or page_num > total:
            raise ValueError("Page number out of range")

        page = _cg.CGPDFDocumentGetPage(doc, page_num)
        if not page:
            raise ValueError("damaged")

        media = _cg.CGPDFPageGetBoxRect(page, _K_CG_PDF_MEDIA_BOX)
        crop = _cg.CGPDFPageGetBoxRect(page, _K_CG_PDF_CROP_BOX)

        box_kind = _K_CG_PDF_CROP_BOX
        eff_box = None
        if _rect_is_valid(crop):
            if _rect_is_valid(media):
                eff_box = _intersect_rects(crop, media)
            else:
                eff_box = crop
        if eff_box is None:
            if not _rect_is_valid(media):
                raise ValueError("damaged")
            box_kind = _K_CG_PDF_MEDIA_BOX
            eff_box = media

        rotation = int(_cg.CGPDFPageGetRotationAngle(page)) % 360
        if rotation in (90, 270):
            rot_w = eff_box.size.height
            rot_h = eff_box.size.width
        else:
            rot_w = eff_box.size.width
            rot_h = eff_box.size.height

        max_px = max(1, int(max_pixels or 2048))
        long_side = max(rot_w, rot_h)
        scale = min(4.0, float(max_px) / long_side)
        w = max(1, min(max_px, int(round(rot_w * scale))))
        h = max(1, min(max_px, int(round(rot_h * scale))))

        color_space = _create_color_space()
        ctx = _cg.CGBitmapContextCreate(
            None, w, h, 8, 0, color_space, _K_CG_IMAGE_ALPHA_PREMULTIPLIED_LAST
        )
        if not ctx:
            raise RuntimeError("Could not create bitmap context for PDF page")

        _cg.CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, 1.0)
        _cg.CGContextFillRect(ctx, CGRect(CGPoint(0.0, 0.0), CGSize(float(w), float(h))))
        _cg.CGContextSetInterpolationQuality(ctx, _K_CG_INTERPOLATION_HIGH)
        _cg.CGContextSetShouldAntialias(ctx, True)
        _cg.CGContextSetAllowsAntialiasing(ctx, True)

        # CGPDFPageGetDrawingTransform only scales down (never up), so scale
        # the context to map (rot_w, rot_h) onto (w, h) and let
        # CGPDFPageGetDrawingTransform handle CropBox origin and /Rotate.
        _cg.CGContextSaveGState(ctx)
        _cg.CGContextScaleCTM(ctx, float(w) / rot_w, float(h) / rot_h)
        transform = _cg.CGPDFPageGetDrawingTransform(
            page,
            box_kind,
            CGRect(CGPoint(0.0, 0.0), CGSize(rot_w, rot_h)),
            0,
            True,
        )
        _cg.CGContextConcatCTM(ctx, transform)
        with _silence_stderr_fd():
            _cg.CGContextDrawPDFPage(ctx, page)
        _cg.CGContextRestoreGState(ctx)

        cg_image = _cg.CGBitmapContextCreateImage(ctx)
        if not cg_image:
            raise RuntimeError("Could not capture rendered PDF image")
        _write_cgimage_png(cg_image, out_png_path)
        return (w, h)
    finally:
        _cf_release(cg_image, ctx, color_space)
        if doc:
            _cg.CGPDFDocumentRelease(doc)


def extract_pdf_page_text(source_path, page_number):
    """Extract UTF-8 text from a 1-based PDF page via pure CoreGraphics CGPDFScanner."""
    _require_available()
    doc = None
    try:
        doc = _open_cgpdf_doc(source_path)
        total = int(_cg.CGPDFDocumentGetNumberOfPages(doc))
        page_num = int(page_number)
        if page_num < 1 or page_num > total:
            return ""
        page = _cg.CGPDFDocumentGetPage(doc, page_num)
        if not page:
            return ""
        return _extract_page_text_cg(page)
    finally:
        if doc:
            _cg.CGPDFDocumentRelease(doc)


# ---------------------------------------------------------------------------
# Slide Graphics Renderer (CoreGraphics + CoreText + ImageIO)
# ---------------------------------------------------------------------------


def _parse_color(value, default=(1.0, 1.0, 1.0, 1.0)):
    if value is None:
        return default
    if isinstance(value, (tuple, list)) and len(value) in (3, 4):
        try:
            nums = [float(v) for v in value]
            if any(v > 1.0 for v in nums):
                nums = [v / 255.0 for v in nums]
            if len(nums) == 3:
                nums.append(1.0)
            return tuple(max(0.0, min(1.0, v)) for v in nums)
        except (TypeError, ValueError):
            return default
    if not isinstance(value, str):
        return default
    s = value.strip()
    if s.startswith("#"):
        s = s[1:]
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) == 6:
        s = s + "ff"
    if len(s) != 8:
        return default
    try:
        r = int(s[0:2], 16) / 255.0
        g = int(s[2:4], 16) / 255.0
        b = int(s[4:6], 16) / 255.0
        a = int(s[6:8], 16) / 255.0
        return (r, g, b, a)
    except ValueError:
        return default


def _safe_float(value, default=0.0):
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out if math.isfinite(out) else default


def _is_dark(rgba):
    r, g, b, _ = rgba
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.45


def _norm_rect_to_cg(x, y, w, h, canvas_w, canvas_h, allow_zero_side=False):
    try:
        fx = float(x if x is not None else 0.0)
        fy = float(y if y is not None else 0.0)
        fw = float(w if w is not None else 0.0)
        fh = float(h if h is not None else 0.0)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(fx) and math.isfinite(fy) and math.isfinite(fw) and math.isfinite(fh)):
        return None
    if allow_zero_side:
        if fw < 0.0 or fh < 0.0 or (fw <= 0.0 and fh <= 0.0):
            return None
    elif fw <= 0.0 or fh <= 0.0:
        return None
    cg_x = fx * canvas_w
    cg_w = fw * canvas_w
    cg_h = fh * canvas_h
    cg_y = canvas_h - (fy + fh) * canvas_h
    return CGRect(CGPoint(cg_x, cg_y), CGSize(cg_w, cg_h))


def _inset_rect(rect, dx, dy):
    nw = rect.size.width - 2.0 * dx
    nh = rect.size.height - 2.0 * dy
    if nw <= 2.0 or nh <= 2.0:
        return rect
    return CGRect(CGPoint(rect.origin.x + dx, rect.origin.y + dy), CGSize(nw, nh))


def _create_ct_font(size_px, bold=False, italic=False, family="Helvetica Neue"):
    name_cf = _cf_string(family or "Helvetica Neue")
    base = None
    styled = None
    try:
        base = _ct.CTFontCreateWithName(name_cf, CGFloat(size_px), None)
        if not base:
            fallback_cf = _cf_string("Helvetica")
            try:
                base = _ct.CTFontCreateWithName(fallback_cf, CGFloat(size_px), None)
            finally:
                _cf_release(fallback_cf)
        if not base:
            return None
        traits = 0
        if bold:
            traits |= _K_CT_FONT_TRAIT_BOLD
        if italic:
            traits |= _K_CT_FONT_TRAIT_ITALIC
        if traits:
            styled = _ct.CTFontCreateCopyWithSymbolicTraits(
                base, CGFloat(size_px), None, traits, traits
            )
            if styled:
                return styled
        ret = base
        base = None
        return ret
    finally:
        _cf_release(base, name_cf)


def _create_paragraph_style(
    align="left",
    line_height_multiple=1.22,
    para_spacing=0.0,
    first_indent=0.0,
    head_indent=0.0,
):
    align_key = (align or "left").strip().lower()
    if align_key == "center":
        align_val = ctypes.c_uint8(_K_CT_TEXT_ALIGNMENT_CENTER)
    elif align_key == "right":
        align_val = ctypes.c_uint8(_K_CT_TEXT_ALIGNMENT_RIGHT)
    elif align_key in ("justify", "justified"):
        align_val = ctypes.c_uint8(_K_CT_TEXT_ALIGNMENT_JUSTIFIED)
    else:
        align_val = ctypes.c_uint8(_K_CT_TEXT_ALIGNMENT_LEFT)

    lb_val = ctypes.c_uint8(_K_CT_LINE_BREAK_BY_WORD_WRAPPING)
    lhm_val = CGFloat(line_height_multiple)
    sp_val = CGFloat(para_spacing)
    fi_val = CGFloat(first_indent)
    hi_val = CGFloat(head_indent)

    settings = (CTParagraphStyleSetting * 6)(
        CTParagraphStyleSetting(
            _K_CT_PARA_SPEC_ALIGNMENT, ctypes.sizeof(align_val), ctypes.addressof(align_val)
        ),
        CTParagraphStyleSetting(
            _K_CT_PARA_SPEC_LINE_BREAK_MODE, ctypes.sizeof(lb_val), ctypes.addressof(lb_val)
        ),
        CTParagraphStyleSetting(
            _K_CT_PARA_SPEC_LINE_HEIGHT_MULTIPLE, ctypes.sizeof(lhm_val), ctypes.addressof(lhm_val)
        ),
        CTParagraphStyleSetting(
            _K_CT_PARA_SPEC_PARAGRAPH_SPACING, ctypes.sizeof(sp_val), ctypes.addressof(sp_val)
        ),
        CTParagraphStyleSetting(
            _K_CT_PARA_SPEC_FIRST_LINE_HEAD_INDENT, ctypes.sizeof(fi_val), ctypes.addressof(fi_val)
        ),
        CTParagraphStyleSetting(
            _K_CT_PARA_SPEC_HEAD_INDENT, ctypes.sizeof(hi_val), ctypes.addressof(hi_val)
        ),
    )
    return _ct.CTParagraphStyleCreate(settings, 6)


def _create_cg_color(color_space, rgba):
    comps = (CGFloat * 4)(rgba[0], rgba[1], rgba[2], rgba[3])
    return _cg.CGColorCreate(color_space, comps)


def _normalize_paragraphs(raw_paragraphs, default_font_pt=18.0):
    if not raw_paragraphs:
        return []
    if isinstance(raw_paragraphs, str):
        lines = [ln.strip() for ln in raw_paragraphs.splitlines() if ln.strip()]
        return [{"text": ln, "fontSize": default_font_pt} for ln in lines]
    result = []
    for item in raw_paragraphs:
        if isinstance(item, str):
            result.append({"text": item, "fontSize": default_font_pt})
        elif isinstance(item, dict):
            result.append(item)
    return result


def _draw_paragraphs(
    ctx,
    color_space,
    rect,
    paragraphs,
    default_color,
    pt_scale,
    canvas_h,
    default_font_pt=18.0,
    compact=False,
):
    items = _normalize_paragraphs(paragraphs, default_font_pt=default_font_pt)
    if not items or rect.size.width <= 1.0 or rect.size.height <= 1.0:
        return

    mas = None
    path = None
    framesetter = None
    frame = None
    temp_refs = []
    try:
        mas = _cf.CFAttributedStringCreateMutable(None, 0)
        if not mas:
            return

        total_items = len(items)
        for idx, para in enumerate(items):
            is_last = idx == total_items - 1
            align = para.get("align") or "left"
            bullet = bool(para.get("bullet"))
            try:
                level = max(0, min(4, int(para.get("level") or 0)))
            except (TypeError, ValueError):
                level = 0

            base_pt = para.get("fontSize")
            try:
                base_pt = float(base_pt) if base_pt is not None else float(default_font_pt)
            except (TypeError, ValueError):
                base_pt = float(default_font_pt)
            base_px = max(8.0, min(canvas_h * 0.28, base_pt * pt_scale))

            runs = para.get("runs")
            if isinstance(runs, list) and runs:
                run_specs = []
                for run in runs:
                    if isinstance(run, str):
                        run_specs.append({"text": run})
                    elif isinstance(run, dict):
                        run_specs.append(run)
            else:
                txt = para.get("text")
                txt = "" if txt is None else str(txt)
                run_specs = [
                    {
                        "text": txt,
                        "fontSize": base_pt,
                        "bold": bool(para.get("bold")),
                        "italic": bool(para.get("italic")),
                        "color": para.get("color"),
                        "fontName": para.get("fontName"),
                    }
                ]

            if bullet and run_specs:
                first_text = str(run_specs[0].get("text") or "")
                stripped = first_text.lstrip()
                if stripped and not stripped.startswith(("\u2022 ", "- ", "\u2013 ", "\u25aa ", "\u25e6 ")):
                    marker = "\u25e6 " if level > 0 else "\u2022 "
                    run_specs[0] = dict(run_specs[0], text=marker + first_text)

            para_start = _cf.CFAttributedStringGetLength(mas)
            for r_idx, run in enumerate(run_specs):
                r_text = str(run.get("text") or "")
                if r_idx == len(run_specs) - 1 and not is_last:
                    r_text = r_text + "\n"
                if not r_text:
                    continue

                r_pt = run.get("fontSize")
                try:
                    r_pt = float(r_pt) if r_pt is not None else base_pt
                except (TypeError, ValueError):
                    r_pt = base_pt
                r_px = max(8.0, min(canvas_h * 0.28, r_pt * pt_scale))
                r_bold = bool(run.get("bold", para.get("bold", False)))
                r_italic = bool(run.get("italic", para.get("italic", False)))
                r_rgba = _parse_color(run.get("color", para.get("color")), default_color)
                r_family = run.get("fontName") or para.get("fontName") or "Helvetica Neue"

                cf_seg = _cf_string(r_text)
                if not cf_seg:
                    continue
                try:
                    seg_start = _cf.CFAttributedStringGetLength(mas)
                    _cf.CFAttributedStringReplaceString(mas, CFRange(seg_start, 0), cf_seg)
                    seg_end = _cf.CFAttributedStringGetLength(mas)
                finally:
                    _cf_release(cf_seg)

                seg_len = seg_end - seg_start
                if seg_len <= 0:
                    continue
                seg_range = CFRange(seg_start, seg_len)

                font = _create_ct_font(r_px, bold=r_bold, italic=r_italic, family=r_family)
                if font:
                    temp_refs.append(font)
                    _cf.CFAttributedStringSetAttribute(mas, seg_range, _K_CT_FONT_ATTR, font)

                cg_col = _create_cg_color(color_space, r_rgba)
                if cg_col:
                    temp_refs.append(cg_col)
                    _cf.CFAttributedStringSetAttribute(mas, seg_range, _K_CT_FG_COLOR_ATTR, cg_col)

            para_end = _cf.CFAttributedStringGetLength(mas)
            if para_end > para_start:
                indent_base = level * base_px * 1.05
                first_indent = indent_base + (base_px * 0.2 if bullet else 0.0)
                head_indent = indent_base + (base_px * 0.9 if bullet else 0.0)
                spacing = 0.0 if compact else (base_px * 0.32)
                lhm = 1.12 if compact else 1.24
                pstyle = _create_paragraph_style(
                    align=align,
                    line_height_multiple=lhm,
                    para_spacing=spacing,
                    first_indent=first_indent,
                    head_indent=head_indent,
                )
                if pstyle:
                    temp_refs.append(pstyle)
                    _cf.CFAttributedStringSetAttribute(
                        mas, CFRange(para_start, para_end - para_start), _K_CT_PARA_STYLE_ATTR, pstyle
                    )

        total_len = _cf.CFAttributedStringGetLength(mas)
        if total_len <= 0:
            return

        path = _cg.CGPathCreateWithRect(rect, None)
        framesetter = _ct.CTFramesetterCreateWithAttributedString(mas)
        if not path or not framesetter:
            return
        frame = _ct.CTFramesetterCreateFrame(framesetter, CFRange(0, total_len), path, None)
        if not frame:
            return

        _cg.CGContextSaveGState(ctx)
        _cg.CGContextClipToRect(ctx, rect)
        _cg.CGContextSetTextMatrix(ctx, _IDENTITY_TRANSFORM)
        _ct.CTFrameDraw(frame, ctx)
        _cg.CGContextRestoreGState(ctx)
    finally:
        _cf_release(frame, framesetter, path, mas)
        if temp_refs:
            _cf_release(*temp_refs)


def _draw_rounded_rect(ctx, rect, fill_rgba=None, stroke_rgba=None, line_width=1.5, radius=0.0):
    if rect.size.width <= 0.0 or rect.size.height <= 0.0:
        return
    if fill_rgba is None and stroke_rgba is None:
        return
    path = None
    try:
        max_r = min(rect.size.width, rect.size.height) * 0.5
        r = max(0.0, min(float(radius or 0.0), max_r))
        if r > 0.5:
            path = _cg.CGPathCreateWithRoundedRect(rect, CGFloat(r), CGFloat(r), None)
        else:
            path = _cg.CGPathCreateWithRect(rect, None)
        if not path:
            return

        _cg.CGContextSaveGState(ctx)
        _cg.CGContextAddPath(ctx, path)
        if fill_rgba is not None:
            _cg.CGContextSetRGBFillColor(ctx, *fill_rgba)
        if stroke_rgba is not None:
            _cg.CGContextSetRGBStrokeColor(ctx, *stroke_rgba)
            _cg.CGContextSetLineWidth(ctx, CGFloat(max(0.5, float(line_width))))

        if fill_rgba is not None and stroke_rgba is not None:
            _cg.CGContextDrawPath(ctx, _K_CG_PATH_FILL_STROKE)
        elif fill_rgba is not None:
            _cg.CGContextDrawPath(ctx, _K_CG_PATH_FILL)
        else:
            _cg.CGContextDrawPath(ctx, _K_CG_PATH_STROKE)
        _cg.CGContextRestoreGState(ctx)
    finally:
        _cf_release(path)


def _draw_ellipse(ctx, rect, fill_rgba=None, stroke_rgba=None, line_width=1.5):
    if rect.size.width <= 0.0 or rect.size.height <= 0.0:
        return
    if fill_rgba is None and stroke_rgba is None:
        return
    _cg.CGContextSaveGState(ctx)
    _cg.CGContextBeginPath(ctx)
    _cg.CGContextAddEllipseInRect(ctx, rect)
    if fill_rgba is not None:
        _cg.CGContextSetRGBFillColor(ctx, *fill_rgba)
    if stroke_rgba is not None:
        _cg.CGContextSetRGBStrokeColor(ctx, *stroke_rgba)
        _cg.CGContextSetLineWidth(ctx, CGFloat(max(0.5, float(line_width))))

    if fill_rgba is not None and stroke_rgba is not None:
        _cg.CGContextDrawPath(ctx, _K_CG_PATH_FILL_STROKE)
    elif fill_rgba is not None:
        _cg.CGContextDrawPath(ctx, _K_CG_PATH_FILL)
    else:
        _cg.CGContextDrawPath(ctx, _K_CG_PATH_STROKE)
    _cg.CGContextRestoreGState(ctx)


def _draw_line(ctx, rect, stroke_rgba, line_width=2.0):
    if stroke_rgba is None:
        return
    _cg.CGContextSaveGState(ctx)
    _cg.CGContextSetRGBStrokeColor(ctx, *stroke_rgba)
    _cg.CGContextSetLineWidth(ctx, CGFloat(max(1.0, float(line_width))))
    _cg.CGContextBeginPath(ctx)
    # Top-left to bottom-right in slide coordinates (Y-up in CoreGraphics)
    x1 = rect.origin.x
    y1 = rect.origin.y + rect.size.height
    x2 = rect.origin.x + rect.size.width
    y2 = rect.origin.y
    _cg.CGContextMoveToPoint(ctx, CGFloat(x1), CGFloat(y1))
    _cg.CGContextAddLineToPoint(ctx, CGFloat(x2), CGFloat(y2))
    _cg.CGContextStrokePath(ctx)
    _cg.CGContextRestoreGState(ctx)


def _format_chart_num(val):
    if abs(val) >= 1000000:
        return "{:.1f}M".format(val / 1000000.0).rstrip("0").rstrip(".")
    if abs(val) >= 10000:
        return "{:.1f}K".format(val / 1000.0).rstrip("0").rstrip(".")
    if float(val).is_integer():
        return str(int(val))
    return "{:.2f}".format(val).rstrip("0").rstrip(".")


def _draw_chart_card(ctx, color_space, rect, shape, dark_bg, pt_scale, canvas_h, fill_rgba=None, stroke_rgba=None, line_width=1.5):
    card_fill = fill_rgba if fill_rgba is not None else (
        (0.15, 0.20, 0.29, 0.96) if dark_bg else (0.96, 0.97, 0.99, 1.0)
    )
    card_stroke = stroke_rgba if stroke_rgba is not None else (
        (0.30, 0.38, 0.50, 1.0) if dark_bg else (0.80, 0.85, 0.91, 1.0)
    )
    radius_px = min(14.0 * (canvas_h / 900.0), min(rect.size.width, rect.size.height) * 0.16)
    _draw_rounded_rect(
        ctx, rect, fill_rgba=card_fill, stroke_rgba=card_stroke,
        line_width=line_width, radius=radius_px,
    )

    card_dark = _is_dark(card_fill)
    title_fg = (0.90, 0.93, 0.98, 1.0) if card_dark else (0.12, 0.16, 0.23, 1.0)
    muted_fg = (0.64, 0.72, 0.82, 1.0) if card_dark else (0.38, 0.45, 0.55, 1.0)
    axis_rgba = (0.45, 0.54, 0.66, 0.65) if card_dark else (0.58, 0.64, 0.72, 0.70)
    grid_rgba = (0.36, 0.44, 0.56, 0.28) if card_dark else (0.76, 0.80, 0.86, 0.45)

    raw_title = str(shape.get("title") or "").strip()
    raw_label = str(shape.get("label") or "").strip()
    title = raw_title or (raw_label if raw_label.lower() != "chart" else "")
    chart_type = str(shape.get("chartType") or "").strip().lower()
    categories = shape.get("categories") if isinstance(shape.get("categories"), list) else []
    raw_series = shape.get("series") if isinstance(shape.get("series"), list) else []

    clean_series = []
    all_vals = []
    for ser in raw_series[:4]:
        if not isinstance(ser, dict):
            continue
        vals = ser.get("values")
        if not isinstance(vals, list):
            continue
        parsed = []
        for v in vals[:24]:
            if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)):
                fv = float(v)
                parsed.append(fv)
                all_vals.append(fv)
            else:
                parsed.append(None)
        if any(v is not None for v in parsed):
            clean_series.append({"name": str(ser.get("name") or "").strip(), "values": parsed})

    has_real_data = chart_type in ("col", "bar", "line") and len(clean_series) > 0 and len(all_vals) > 0

    if not has_real_data or rect.size.width < 60.0 or rect.size.height < 48.0:
        # Honest placeholder with zero invented numerical geometry.
        lines = []
        if title:
            lines.append({"text": title, "fontSize": 13.5, "bold": True, "align": "center", "color": title_fg})
        lines.append({"text": "Chart preview unavailable", "fontSize": 11.5, "bold": False, "align": "center", "color": muted_fg})
        box_h = min(rect.size.height * 0.72, (62.0 if title else 34.0) * (canvas_h / 900.0))
        box_rect = CGRect(
            CGPoint(rect.origin.x + rect.size.width * 0.08, rect.origin.y + (rect.size.height - box_h) * 0.5),
            CGSize(rect.size.width * 0.84, max(20.0, box_h)),
        )
        _draw_paragraphs(
            ctx, color_space, box_rect, lines,
            default_color=muted_fg, pt_scale=pt_scale, canvas_h=canvas_h,
            default_font_pt=12.0, compact=True,
        )
        return

    series_colors = (
        (0.36, 0.64, 0.98, 0.95) if card_dark else (0.15, 0.39, 0.92, 0.92),
        (0.35, 0.78, 0.66, 0.95) if card_dark else (0.06, 0.55, 0.45, 0.92),
        (0.95, 0.65, 0.32, 0.95) if card_dark else (0.85, 0.47, 0.08, 0.92),
        (0.70, 0.56, 0.96, 0.95) if card_dark else (0.49, 0.28, 0.85, 0.92),
    )

    pad_x = max(12.0, rect.size.width * 0.07)
    pad_top = max(10.0, rect.size.height * 0.06)
    pad_bot = max(10.0, rect.size.height * 0.06)
    title_h = 0.0
    if title:
        title_h = max(20.0, min(rect.size.height * 0.22, 34.0 * (canvas_h / 900.0)))
        title_rect = CGRect(
            CGPoint(rect.origin.x + pad_x, rect.origin.y + rect.size.height - pad_top - title_h),
            CGSize(rect.size.width - 2.0 * pad_x, title_h),
        )
        _draw_paragraphs(
            ctx, color_space, title_rect,
            [{"text": title, "fontSize": 13.0, "bold": True, "align": "center"}],
            default_color=title_fg, pt_scale=pt_scale, canvas_h=canvas_h,
            default_font_pt=13.0, compact=True,
        )

    n_cats = max(len(categories), max(len(s["values"]) for s in clean_series))
    n_ser = len(clean_series)
    lo = min(0.0, min(all_vals))
    hi = max(0.0, max(all_vals))
    span = hi - lo
    if span <= 1e-12:
        hi = 1.0
        lo = 0.0
        span = 1.0

    if chart_type == "bar":
        label_w = min(rect.size.width * 0.28, 96.0 * (canvas_h / 900.0)) if any(categories) else 0.0
        val_pad_r = max(24.0, rect.size.width * 0.08)
        px0 = rect.origin.x + pad_x + label_w
        py0 = rect.origin.y + pad_bot
        pw = max(24.0, rect.size.width - 2.0 * pad_x - label_w - val_pad_r)
        ph = max(24.0, rect.size.height - pad_top - title_h - pad_bot - 6.0)
        zero_x = px0 + pw * ((0.0 - lo) / span)

        _cg.CGContextSaveGState(ctx)
        _cg.CGContextSetRGBStrokeColor(ctx, *axis_rgba)
        _cg.CGContextSetLineWidth(ctx, CGFloat(1.0))
        _cg.CGContextBeginPath(ctx)
        _cg.CGContextMoveToPoint(ctx, CGFloat(zero_x), CGFloat(py0))
        _cg.CGContextAddLineToPoint(ctx, CGFloat(zero_x), CGFloat(py0 + ph))
        _cg.CGContextStrokePath(ctx)
        _cg.CGContextRestoreGState(ctx)

        group_h = ph / float(max(1, n_cats))
        bar_h = max(4.0, (group_h * 0.72) / float(n_ser))
        for ci in range(n_cats):
            # Category 0 at top in Y-up CoreGraphics coordinates
            gy_top = py0 + ph - ci * group_h
            gy_mid = gy_top - group_h * 0.5
            group_span = bar_h * n_ser
            start_y = gy_mid + group_span * 0.5
            for si, ser in enumerate(clean_series):
                vals = ser["values"]
                if ci >= len(vals) or vals[ci] is None:
                    continue
                v = vals[ci]
                vx = px0 + pw * ((v - lo) / span)
                bx = min(zero_x, vx)
                bw = max(2.0, abs(vx - zero_x))
                by = start_y - (si + 1) * bar_h + 1.0
                bh = max(2.0, bar_h - 2.0)
                brect = CGRect(CGPoint(bx, by), CGSize(bw, bh))
                _draw_rounded_rect(ctx, brect, fill_rgba=series_colors[si % len(series_colors)], radius=min(3.0, bh * 0.35))
            if label_w >= 20.0 and ci < len(categories) and categories[ci]:
                lrect = CGRect(CGPoint(rect.origin.x + pad_x, gy_top - group_h), CGSize(label_w - 6.0, group_h))
                _draw_paragraphs(
                    ctx, color_space, lrect,
                    [{"text": str(categories[ci]), "fontSize": 10.0, "align": "right"}],
                    default_color=muted_fg, pt_scale=pt_scale, canvas_h=canvas_h,
                    default_font_pt=10.0, compact=True,
                )
        return

    # Vertical "col" bar chart or "line" chart
    cat_h = max(18.0, min(28.0 * (canvas_h / 900.0), rect.size.height * 0.16)) if any(categories) else 4.0
    top_val_h = 18.0 * (canvas_h / 900.0)
    px0 = rect.origin.x + pad_x
    py0 = rect.origin.y + pad_bot + cat_h
    pw = max(24.0, rect.size.width - 2.0 * pad_x)
    ph = max(24.0, rect.size.height - pad_top - title_h - top_val_h - pad_bot - cat_h)
    zero_y = py0 + ph * ((0.0 - lo) / span)

    # Subtle horizontal gridlines + zero baseline
    _cg.CGContextSaveGState(ctx)
    _cg.CGContextSetRGBStrokeColor(ctx, *grid_rgba)
    _cg.CGContextSetLineWidth(ctx, CGFloat(1.0))
    for frac in (0.25, 0.5, 0.75, 1.0):
        gy = py0 + ph * frac
        _cg.CGContextBeginPath(ctx)
        _cg.CGContextMoveToPoint(ctx, CGFloat(px0), CGFloat(gy))
        _cg.CGContextAddLineToPoint(ctx, CGFloat(px0 + pw), CGFloat(gy))
        _cg.CGContextStrokePath(ctx)
    _cg.CGContextSetRGBStrokeColor(ctx, *axis_rgba)
    _cg.CGContextBeginPath(ctx)
    _cg.CGContextMoveToPoint(ctx, CGFloat(px0), CGFloat(zero_y))
    _cg.CGContextAddLineToPoint(ctx, CGFloat(px0 + pw), CGFloat(zero_y))
    _cg.CGContextStrokePath(ctx)
    _cg.CGContextRestoreGState(ctx)

    group_w = pw / float(max(1, n_cats))
    if chart_type == "col":
        inner_w = group_w * 0.68
        bar_gap = min(4.0, inner_w * 0.08) if n_ser > 1 else 0.0
        bw = max(3.0, (inner_w - bar_gap * (n_ser - 1)) / float(n_ser))
        show_vals = (n_cats * n_ser) <= 12 and bw >= 22.0
        for ci in range(n_cats):
            gx0 = px0 + ci * group_w + (group_w - inner_w) * 0.5
            for si, ser in enumerate(clean_series):
                vals = ser["values"]
                if ci >= len(vals) or vals[ci] is None:
                    continue
                v = vals[ci]
                vy = py0 + ph * ((v - lo) / span)
                by = min(zero_y, vy)
                bh = max(2.0, abs(vy - zero_y))
                bx = gx0 + si * (bw + bar_gap)
                brect = CGRect(CGPoint(bx, by), CGSize(bw, bh))
                _draw_rounded_rect(ctx, brect, fill_rgba=series_colors[si % len(series_colors)], radius=min(4.0, bw * 0.25))
                if show_vals:
                    vrect = CGRect(
                        CGPoint(bx - 4.0, (by + bh + 2.0) if v >= 0 else max(py0 - 2.0, by - top_val_h)),
                        CGSize(bw + 8.0, top_val_h),
                    )
                    _draw_paragraphs(
                        ctx, color_space, vrect,
                        [{"text": _format_chart_num(v), "fontSize": 9.5, "align": "center"}],
                        default_color=muted_fg, pt_scale=pt_scale, canvas_h=canvas_h,
                        default_font_pt=9.5, compact=True,
                    )
    else:
        # Line / area series plot
        dot_r = max(2.5, min(5.0, group_w * 0.1))
        for si, ser in enumerate(clean_series):
            col = series_colors[si % len(series_colors)]
            pts = []
            for ci, v in enumerate(ser["values"]):
                if v is None:
                    pts.append(None)
                    continue
                cx = px0 + (ci + 0.5) * group_w
                cy = py0 + ph * ((v - lo) / span)
                pts.append((cx, cy))
            _cg.CGContextSaveGState(ctx)
            _cg.CGContextSetRGBStrokeColor(ctx, *col)
            _cg.CGContextSetLineWidth(ctx, CGFloat(max(2.0, 2.5 * (canvas_h / 900.0))))
            started = False
            for pt in pts:
                if pt is None:
                    if started:
                        _cg.CGContextStrokePath(ctx)
                        started = False
                    continue
                if not started:
                    _cg.CGContextBeginPath(ctx)
                    _cg.CGContextMoveToPoint(ctx, CGFloat(pt[0]), CGFloat(pt[1]))
                    started = True
                else:
                    _cg.CGContextAddLineToPoint(ctx, CGFloat(pt[0]), CGFloat(pt[1]))
            if started:
                _cg.CGContextStrokePath(ctx)
            _cg.CGContextSetRGBFillColor(ctx, *col)
            for pt in pts:
                if pt is not None:
                    drect = CGRect(CGPoint(pt[0] - dot_r, pt[1] - dot_r), CGSize(dot_r * 2.0, dot_r * 2.0))
                    _cg.CGContextBeginPath(ctx)
                    _cg.CGContextAddEllipseInRect(ctx, drect)
                    _cg.CGContextDrawPath(ctx, _K_CG_PATH_FILL)
            _cg.CGContextRestoreGState(ctx)

    # Category labels along X-axis
    if any(categories) and cat_h >= 14.0:
        stride = max(1, int(math.ceil(n_cats / max(1.0, pw / 48.0))))
        for ci in range(0, min(n_cats, len(categories)), stride):
            lbl = str(categories[ci] or "").strip()
            if not lbl:
                continue
            lrect = CGRect(
                CGPoint(px0 + ci * group_w, rect.origin.y + pad_bot * 0.5),
                CGSize(group_w * stride, cat_h),
            )
            _draw_paragraphs(
                ctx, color_space, lrect,
                [{"text": lbl, "fontSize": 9.5, "align": "center"}],
                default_color=muted_fg, pt_scale=pt_scale, canvas_h=canvas_h,
                default_font_pt=9.5, compact=True,
            )


def _cf_dict_get_double(cf_dict, key_ptr):
    if not cf_dict or not key_ptr:
        return None
    val_ptr = _cf.CFDictionaryGetValue(cf_dict, key_ptr)
    if not val_ptr:
        return None
    out = ctypes.c_double(0.0)
    if _cf.CFNumberGetValue(val_ptr, _K_CF_NUMBER_FLOAT64_TYPE, ctypes.byref(out)):
        fval = float(out.value)
        if math.isfinite(fval):
            return fval
    return None


def _draw_image_bytes(ctx, rect, raw_bytes, aspect_fill=False, max_pixels=1920):
    if not raw_bytes or rect.size.width <= 0.0 or rect.size.height <= 0.0:
        return
    if isinstance(raw_bytes, (bytearray, memoryview)):
        raw_bytes = bytes(raw_bytes)
    if not isinstance(raw_bytes, bytes):
        return

    cf_data = None
    src = None
    props = None
    num_max_px = None
    opts = None
    cg_img = None
    try:
        cf_data = _cf.CFDataCreate(None, raw_bytes, len(raw_bytes))
        if not cf_data:
            return
        src = _iio.CGImageSourceCreateWithData(cf_data, None)
        if not src or _iio.CGImageSourceGetCount(src) <= 0:
            return

        # Guard against image bombs before decoding any pixel buffer
        props = _iio.CGImageSourceCopyPropertiesAtIndex(src, 0, None)
        if props:
            src_w = _cf_dict_get_double(props, _K_CG_IMG_PROP_PIXEL_WIDTH)
            src_h = _cf_dict_get_double(props, _K_CG_IMG_PROP_PIXEL_HEIGHT)
            if src_w is not None and src_h is not None:
                if (
                    src_w <= 0.0
                    or src_h <= 0.0
                    or src_w > _MAX_IMAGE_DIM
                    or src_h > _MAX_IMAGE_DIM
                    or (src_w * src_h) > _MAX_IMAGE_PIXELS
                ):
                    return

        max_px_cap = max(64, int(max_pixels or 1920))
        dest_side = max(float(rect.size.width), float(rect.size.height))
        thumb_max_px = max(64, min(max_px_cap, int(math.ceil(dest_side * 1.25))))

        c_max_px = ctypes.c_int64(thumb_max_px)
        num_max_px = _cf.CFNumberCreate(None, _K_CF_NUMBER_SINT64_TYPE, ctypes.byref(c_max_px))
        if not num_max_px:
            return

        keys = (ctypes.c_void_p * 4)(
            _K_CG_IMG_SRC_THUMB_ALWAYS,
            _K_CG_IMG_SRC_THUMB_TRANSFORM,
            _K_CG_IMG_SRC_CACHE_IMMED,
            _K_CG_IMG_SRC_THUMB_MAX_PX,
        )
        vals = (ctypes.c_void_p * 4)(
            _K_CF_BOOLEAN_TRUE,
            _K_CF_BOOLEAN_TRUE,
            _K_CF_BOOLEAN_FALSE,
            num_max_px,
        )
        opts = _cf.CFDictionaryCreate(
            None, keys, vals, 4, _K_CF_TYPE_DICT_KEY_CBS, _K_CF_TYPE_DICT_VAL_CBS
        )
        if not opts:
            return

        cg_img = _iio.CGImageSourceCreateThumbnailAtIndex(src, 0, opts)
        if not cg_img:
            return

        img_w = float(_cg.CGImageGetWidth(cg_img))
        img_h = float(_cg.CGImageGetHeight(cg_img))
        if img_w <= 0.0 or img_h <= 0.0:
            return

        sx = rect.size.width / img_w
        sy = rect.size.height / img_h
        scale = max(sx, sy) if aspect_fill else min(sx, sy)
        draw_w = img_w * scale
        draw_h = img_h * scale
        draw_x = rect.origin.x + (rect.size.width - draw_w) * 0.5
        draw_y = rect.origin.y + (rect.size.height - draw_h) * 0.5
        draw_rect = CGRect(CGPoint(draw_x, draw_y), CGSize(draw_w, draw_h))

        _cg.CGContextSaveGState(ctx)
        _cg.CGContextClipToRect(ctx, rect)
        _cg.CGContextSetInterpolationQuality(ctx, _K_CG_INTERPOLATION_HIGH)
        _cg.CGContextDrawImage(ctx, draw_rect, cg_img)
        _cg.CGContextRestoreGState(ctx)
    finally:
        _cf_release(cg_img, opts, num_max_px, props, src, cf_data)


def _draw_table(ctx, color_space, rect, rows, dark_bg, pt_scale, canvas_h):
    if not rows or rect.size.width <= 4.0 or rect.size.height <= 4.0:
        return
    norm_rows = []
    for row in rows:
        if isinstance(row, (list, tuple)):
            norm_rows.append(["" if c is None else str(c) for c in row])
    if not norm_rows:
        return

    n_cols = max((len(r) for r in norm_rows), default=0)
    if n_cols <= 0:
        return
    max_cols = min(n_cols, 24)
    max_rows = max(1, min(len(norm_rows), max(1, int(rect.size.height // 18))))
    visible_rows = norm_rows[:max_rows]
    n_rows = len(visible_rows)

    row_h = rect.size.height / float(n_rows)
    col_w = rect.size.width / float(max_cols)

    if dark_bg:
        header_bg = (0.20, 0.25, 0.34, 1.0)
        even_bg = (0.12, 0.16, 0.24, 1.0)
        odd_bg = (0.15, 0.20, 0.28, 1.0)
        border_col = (0.31, 0.38, 0.48, 1.0)
        header_fg = (0.97, 0.98, 0.99, 1.0)
        body_fg = (0.90, 0.93, 0.97, 1.0)
    else:
        header_bg = (0.12, 0.17, 0.26, 1.0)
        even_bg = (1.0, 1.0, 1.0, 1.0)
        odd_bg = (0.97, 0.98, 0.99, 1.0)
        border_col = (0.80, 0.84, 0.89, 1.0)
        header_fg = (1.0, 1.0, 1.0, 1.0)
        body_fg = (0.12, 0.16, 0.23, 1.0)

    cell_px = max(9.0, min(12.5 * pt_scale, row_h * 0.34))
    cell_pt = cell_px / pt_scale if pt_scale > 0 else 11.5
    pad_x = max(4.0, min(10.0, col_w * 0.05))
    pad_y = max(2.0, min(6.0, row_h * 0.10))
    line_w = max(0.75, canvas_h / 900.0)

    for r_idx, row in enumerate(visible_rows):
        cell_y = rect.origin.y + rect.size.height - (r_idx + 1) * row_h
        is_header = r_idx == 0
        row_bg = header_bg if is_header else (even_bg if r_idx % 2 == 1 else odd_bg)
        fg = header_fg if is_header else body_fg

        row_rect = CGRect(CGPoint(rect.origin.x, cell_y), CGSize(rect.size.width, row_h))
        _cg.CGContextSetRGBFillColor(ctx, *row_bg)
        _cg.CGContextFillRect(ctx, row_rect)

        for c_idx in range(max_cols):
            cell_x = rect.origin.x + c_idx * col_w
            cell_rect = CGRect(CGPoint(cell_x, cell_y), CGSize(col_w, row_h))

            _cg.CGContextSetRGBStrokeColor(ctx, *border_col)
            _cg.CGContextSetLineWidth(ctx, CGFloat(line_w))
            _cg.CGContextStrokeRect(ctx, cell_rect)

            text = row[c_idx] if c_idx < len(row) else ""
            if text:
                inner = _inset_rect(cell_rect, pad_x, pad_y)
                _draw_paragraphs(
                    ctx,
                    color_space,
                    inner,
                    [{"text": text, "fontSize": cell_pt, "bold": is_header, "align": "left"}],
                    default_color=fg,
                    pt_scale=pt_scale,
                    canvas_h=canvas_h,
                    default_font_pt=cell_pt,
                    compact=True,
                )


def _draw_slide_badge(ctx, color_space, canvas_w, canvas_h, pt_scale, number, total, dark_bg, pill=False):
    if number is None:
        return
    label = f"{number} / {total}" if total else str(number)
    badge_w = canvas_w * 0.09
    badge_h = canvas_h * 0.048
    margin_x = canvas_w * 0.035
    margin_y = canvas_h * 0.03
    badge_rect = CGRect(
        CGPoint(canvas_w - margin_x - badge_w, margin_y),
        CGSize(badge_w, badge_h),
    )

    if pill:
        fill = (0.20, 0.25, 0.34, 0.92) if dark_bg else (0.95, 0.96, 0.98, 0.95)
        stroke = (0.31, 0.38, 0.48, 0.9) if dark_bg else (0.80, 0.84, 0.89, 1.0)
        _draw_rounded_rect(
            ctx,
            badge_rect,
            fill_rgba=fill,
            stroke_rgba=stroke,
            line_width=max(1.0, canvas_h / 900.0),
            radius=badge_h * 0.45,
        )
        fg = (0.88, 0.92, 0.97, 1.0) if dark_bg else (0.28, 0.34, 0.42, 1.0)
        align = "center"
        inner = _inset_rect(badge_rect, badge_w * 0.08, badge_h * 0.16)
    else:
        fg = (0.64, 0.70, 0.78, 0.95) if dark_bg else (0.39, 0.45, 0.55, 0.95)
        align = "right"
        inner = badge_rect

    _draw_paragraphs(
        ctx,
        color_space,
        inner,
        [{"text": label, "fontSize": 11.5, "bold": pill, "align": align}],
        default_color=fg,
        pt_scale=pt_scale,
        canvas_h=canvas_h,
        default_font_pt=11.5,
        compact=True,
    )


def _draw_footer_note(ctx, color_space, canvas_w, canvas_h, pt_scale, footer_note, dark_bg):
    note = str(footer_note or "").strip()
    if not note:
        return
    margin_x = canvas_w * 0.035
    margin_y = canvas_h * 0.025
    note_w = canvas_w * 0.78
    note_h = canvas_h * 0.05
    note_rect = CGRect(CGPoint(margin_x, margin_y), CGSize(note_w, note_h))
    fg = (0.64, 0.70, 0.78, 0.90) if dark_bg else (0.42, 0.48, 0.57, 0.92)
    _draw_paragraphs(
        ctx,
        color_space,
        note_rect,
        [{"text": note, "fontSize": 11.0, "bold": False, "align": "left"}],
        default_color=fg,
        pt_scale=pt_scale,
        canvas_h=canvas_h,
        default_font_pt=11.0,
        compact=True,
    )


def _render_fallback_layout(ctx, color_space, slide_spec, canvas_w, canvas_h, pt_scale, dark_bg):
    title = str(slide_spec.get("title") or "").strip()
    number = slide_spec.get("number")
    total = slide_spec.get("total")
    if not title and number is not None:
        title = f"Slide {number}"

    # Dark header band at the top of the slide (top 22% of canvas)
    header_h = canvas_h * 0.22
    header_y = canvas_h - header_h
    header_rect = CGRect(CGPoint(0.0, header_y), CGSize(float(canvas_w), header_h))
    _cg.CGContextSetRGBFillColor(ctx, 0.07, 0.11, 0.18, 1.0)
    _cg.CGContextFillRect(ctx, header_rect)

    # Subtle accent bar beneath header
    accent_h = max(4.0, canvas_h * 0.008)
    accent_rect = CGRect(CGPoint(0.0, header_y - accent_h), CGSize(float(canvas_w), accent_h))
    _cg.CGContextSetRGBFillColor(ctx, 0.23, 0.51, 0.96, 1.0)
    _cg.CGContextFillRect(ctx, accent_rect)

    if title:
        title_rect = _norm_rect_to_cg(0.055, 0.048, 0.89, 0.15, canvas_w, canvas_h)
        if title_rect is not None:
            _draw_paragraphs(
                ctx,
                color_space,
                title_rect,
                [{"text": title, "fontSize": 30.0, "bold": True, "color": "#F8FAFC", "align": "left"}],
                default_color=(0.97, 0.98, 0.99, 1.0),
                pt_scale=pt_scale,
                canvas_h=canvas_h,
                default_font_pt=30.0,
            )

    raw_text = slide_spec.get("text")
    text_items = []
    if isinstance(raw_text, str):
        lines = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
        use_bullets = len(lines) > 1
        text_items = [
            {"text": ln, "fontSize": 18.0, "bullet": use_bullets}
            for ln in lines
        ]
    elif isinstance(raw_text, list):
        use_bullets = len(raw_text) > 1
        for entry in raw_text:
            if isinstance(entry, str) and entry.strip():
                text_items.append({"text": entry.strip(), "fontSize": 18.0, "bullet": use_bullets})
            elif isinstance(entry, dict):
                item = dict(entry)
                if "fontSize" not in item:
                    item["fontSize"] = 18.0
                if "bullet" not in item and use_bullets:
                    item["bullet"] = True
                text_items.append(item)

    table_rows = slide_spec.get("tableRows") or slide_spec.get("rows")
    if isinstance(table_rows, list) and table_rows and isinstance(table_rows[0], list):
        # Unwrap list-of-tables if caller passed [[[cell, ...], ...], ...]
        if table_rows[0] and isinstance(table_rows[0][0], list):
            table_rows = table_rows[0]
    else:
        table_rows = None

    body_fg = (0.93, 0.95, 0.98, 1.0) if dark_bg else (0.12, 0.16, 0.23, 1.0)

    if text_items and table_rows:
        text_rect = _norm_rect_to_cg(0.06, 0.27, 0.88, 0.29, canvas_w, canvas_h)
        table_rect = _norm_rect_to_cg(0.06, 0.58, 0.88, 0.29, canvas_w, canvas_h)
        if text_rect is not None:
            _draw_paragraphs(
                ctx, color_space, text_rect, text_items,
                default_color=body_fg, pt_scale=pt_scale, canvas_h=canvas_h, default_font_pt=17.0,
            )
        if table_rect is not None:
            _draw_table(ctx, color_space, table_rect, table_rows, dark_bg, pt_scale, canvas_h)
    elif text_items:
        text_rect = _norm_rect_to_cg(0.06, 0.28, 0.88, 0.59, canvas_w, canvas_h)
        if text_rect is not None:
            _draw_paragraphs(
                ctx, color_space, text_rect, text_items,
                default_color=body_fg, pt_scale=pt_scale, canvas_h=canvas_h, default_font_pt=18.5,
            )
    elif table_rows:
        table_rect = _norm_rect_to_cg(0.06, 0.28, 0.88, 0.58, canvas_w, canvas_h)
        if table_rect is not None:
            _draw_table(ctx, color_space, table_rect, table_rows, dark_bg, pt_scale, canvas_h)

    _draw_slide_badge(ctx, color_space, canvas_w, canvas_h, pt_scale, number, total, dark_bg, pill=True)


def _draw_shape_geometry(ctx, color_space, rect, shape, geom_key, fill_rgba, stroke_rgba, lw, dark_bg, pt_scale, canvas_h):
    if geom_key in ("ellipse", "oval"):
        _draw_ellipse(ctx, rect, fill_rgba=fill_rgba, stroke_rgba=stroke_rgba, line_width=lw)
    elif geom_key == "line":
        line_col = stroke_rgba if stroke_rgba is not None else fill_rgba
        if line_col is None:
            line_col = (0.65, 0.72, 0.82, 1.0) if dark_bg else (0.25, 0.33, 0.44, 1.0)
        _draw_line(ctx, rect, line_col, line_width=max(1.5, lw))
    elif geom_key == "chart":
        _draw_chart_card(
            ctx, color_space, rect, shape, dark_bg, pt_scale, canvas_h,
            fill_rgba=fill_rgba, stroke_rgba=stroke_rgba, line_width=lw,
        )
    else:
        radius = shape.get("cornerRadius")
        if radius is None:
            radius = shape.get("radius")
        if radius is None and (geom_key == "roundrect" or shape.get("rounded")):
            radius = min(16.0, min(rect.size.width, rect.size.height) * 0.16 * (900.0 / max(1.0, float(canvas_h))))
        try:
            radius_px = float(radius or 0.0) * (canvas_h / 900.0)
        except (TypeError, ValueError):
            radius_px = 0.0
        _draw_rounded_rect(
            ctx, rect, fill_rgba=fill_rgba, stroke_rgba=stroke_rgba,
            line_width=lw, radius=radius_px,
        )


def render_slide_to_png(slide_spec, out_png_path, max_pixels=1920):
    """Render a presentation slide dictionary to a crisp PNG via CoreGraphics/CoreText."""
    _require_available()
    spec = slide_spec if isinstance(slide_spec, dict) else {}

    try:
        raw_w = float(spec.get("width") or 1600.0)
        raw_h = float(spec.get("height") or 900.0)
    except (TypeError, ValueError):
        raw_w, raw_h = 1600.0, 900.0
    if not (math.isfinite(raw_w) and math.isfinite(raw_h) and raw_w > 0.0 and raw_h > 0.0):
        raw_w, raw_h = 1600.0, 900.0

    max_px = max(1, int(max_pixels or 1920))
    scale = min(1.0, float(max_px) / max(raw_w, raw_h))
    canvas_w = max(1, int(round(raw_w * scale)))
    canvas_h = max(1, int(round(raw_h * scale)))

    try:
        pt_height = float(spec.get("ptHeight") or 540.0)
    except (TypeError, ValueError):
        pt_height = 540.0
    if not (math.isfinite(pt_height) and pt_height > 0.0):
        pt_height = 540.0
    pt_scale = float(canvas_h) / pt_height

    bg_rgba = _parse_color(spec.get("bgColor"), (1.0, 1.0, 1.0, 1.0))
    dark_bg = _is_dark(bg_rgba)

    shapes = spec.get("shapes")
    if not isinstance(shapes, list):
        shapes = []

    color_space = None
    ctx = None
    cg_image = None
    try:
        color_space = _create_color_space()
        ctx = _cg.CGBitmapContextCreate(
            None, canvas_w, canvas_h, 8, 0, color_space, _K_CG_IMAGE_ALPHA_PREMULTIPLIED_LAST
        )
        if not ctx:
            raise RuntimeError("Could not create bitmap context for slide")

        _cg.CGContextSetInterpolationQuality(ctx, _K_CG_INTERPOLATION_HIGH)
        _cg.CGContextSetShouldAntialias(ctx, True)
        _cg.CGContextSetAllowsAntialiasing(ctx, True)
        _cg.CGContextSetShouldSmoothFonts(ctx, True)

        # Background fill
        canvas_rect = CGRect(CGPoint(0.0, 0.0), CGSize(float(canvas_w), float(canvas_h)))
        _cg.CGContextSetRGBFillColor(ctx, *bg_rgba)
        _cg.CGContextFillRect(ctx, canvas_rect)

        bg_image = spec.get("bgImage")
        if bg_image:
            _draw_image_bytes(ctx, canvas_rect, bg_image, aspect_fill=True, max_pixels=max_px)

        if not shapes:
            _render_fallback_layout(ctx, color_space, spec, canvas_w, canvas_h, pt_scale, dark_bg)
        else:
            has_full_bg = bool(bg_image) or any(
                isinstance(s, dict)
                and s.get("kind") in ("rect", "image")
                and _safe_float(s.get("w"), 0.0) >= 0.95
                and _safe_float(s.get("h"), 0.0) >= 0.95
                for s in shapes
            )

            if not has_full_bg:
                stripe_h = max(4.0, canvas_h * 0.008)
                stripe_rect = CGRect(
                    CGPoint(0.0, float(canvas_h) - stripe_h),
                    CGSize(float(canvas_w), stripe_h),
                )
                if dark_bg:
                    _cg.CGContextSetRGBFillColor(ctx, 0.38, 0.65, 0.98, 1.0)
                else:
                    _cg.CGContextSetRGBFillColor(ctx, 0.23, 0.51, 0.96, 1.0)
                _cg.CGContextFillRect(ctx, stripe_rect)

            for shape in shapes:
                if not isinstance(shape, dict):
                    continue
                kind = str(shape.get("kind") or "").strip().lower()
                geom_key = str(shape.get("geom") or "").strip().lower()
                if not geom_key and kind in ("ellipse", "oval", "roundrect", "line", "chart"):
                    geom_key = kind
                is_line = kind == "line" or geom_key == "line"
                rect = _norm_rect_to_cg(
                    shape.get("x"), shape.get("y"), shape.get("w"), shape.get("h"),
                    canvas_w, canvas_h, allow_zero_side=is_line,
                )
                if rect is None:
                    continue

                rot_raw = shape.get("rot")
                if rot_raw is None:
                    rot_raw = shape.get("rotation")
                rot_deg = _safe_float(rot_raw, 0.0)
                flip_h = bool(shape.get("flipH"))
                flip_v = bool(shape.get("flipV"))
                has_xform = abs(rot_deg) > 1e-6 or flip_h or flip_v

                if has_xform:
                    cx = rect.origin.x + rect.size.width * 0.5
                    cy = rect.origin.y + rect.size.height * 0.5
                    _cg.CGContextSaveGState(ctx)
                    _cg.CGContextTranslateCTM(ctx, CGFloat(cx), CGFloat(cy))
                    if abs(rot_deg) > 1e-6:
                        _cg.CGContextRotateCTM(ctx, CGFloat(-math.radians(rot_deg)))
                    if flip_h or flip_v:
                        _cg.CGContextScaleCTM(
                            ctx,
                            CGFloat(-1.0 if flip_h else 1.0),
                            CGFloat(-1.0 if flip_v else 1.0),
                        )
                    _cg.CGContextTranslateCTM(ctx, CGFloat(-cx), CGFloat(-cy))

                try:
                    if kind in ("rect", "ellipse", "oval", "roundrect", "line", "chart"):
                        fill_raw = shape.get("fillColor") or shape.get("fill") or shape.get("bgColor")
                        stroke_raw = (
                            shape.get("strokeColor") or shape.get("borderColor") or shape.get("stroke")
                        )
                        fill_rgba = _parse_color(fill_raw, None) if fill_raw is not None else None
                        stroke_rgba = _parse_color(stroke_raw, None) if stroke_raw is not None else None
                        if fill_rgba is None and stroke_rgba is None and geom_key not in ("line", "chart"):
                            fill_rgba = (0.18, 0.23, 0.32, 1.0) if dark_bg else (0.95, 0.96, 0.98, 1.0)
                            stroke_rgba = (0.31, 0.38, 0.48, 1.0) if dark_bg else (0.80, 0.84, 0.89, 1.0)

                        try:
                            lw = float(
                                shape.get("strokeWidth") or shape.get("lineWidth") or 1.5
                            ) * (canvas_h / 900.0)
                        except (TypeError, ValueError):
                            lw = 1.5 * (canvas_h / 900.0)

                        _draw_shape_geometry(
                            ctx, color_space, rect, shape, geom_key or "rect",
                            fill_rgba, stroke_rgba, lw, dark_bg, pt_scale, canvas_h,
                        )

                        inner_paras = shape.get("paragraphs") or shape.get("text")
                        if inner_paras and geom_key not in ("line", "chart"):
                            rect_dark = _is_dark(fill_rgba) if fill_rgba is not None else dark_bg
                            rect_fg = (0.97, 0.98, 0.99, 1.0) if rect_dark else (0.12, 0.16, 0.23, 1.0)
                            pad_x = min(14.0 * (canvas_w / 1600.0), rect.size.width * 0.08)
                            pad_y = min(10.0 * (canvas_h / 900.0), rect.size.height * 0.10)
                            _draw_paragraphs(
                                ctx, color_space, _inset_rect(rect, pad_x, pad_y), inner_paras,
                                default_color=rect_fg, pt_scale=pt_scale, canvas_h=canvas_h,
                            )

                    elif kind == "image":
                        raw_img = shape.get("bytes")
                        if not raw_img and shape.get("path"):
                            try:
                                with open(shape["path"], "rb") as fh:
                                    raw_img = fh.read()
                            except OSError:
                                raw_img = None
                        _draw_image_bytes(
                            ctx, rect, raw_img,
                            aspect_fill=bool(shape.get("cover")),
                            max_pixels=max_px,
                        )

                    elif kind == "table":
                        rows = shape.get("rows") or []
                        _draw_table(ctx, color_space, rect, rows, dark_bg, pt_scale, canvas_h)

                    elif kind == "text":
                        fill_raw = shape.get("fillColor") or shape.get("fill")
                        stroke_raw = shape.get("strokeColor") or shape.get("borderColor") or shape.get("stroke")
                        fill_rgba = _parse_color(fill_raw, None) if fill_raw is not None else None
                        stroke_rgba = _parse_color(stroke_raw, None) if stroke_raw is not None else None
                        try:
                            lw = float(
                                shape.get("strokeWidth") or shape.get("lineWidth") or 1.0
                            ) * (canvas_h / 900.0)
                        except (TypeError, ValueError):
                            lw = max(1.0, canvas_h / 900.0)
                        if fill_rgba is not None or stroke_rgba is not None or geom_key in ("line", "chart"):
                            _draw_shape_geometry(
                                ctx, color_space, rect, shape, geom_key or "rect",
                                fill_rgba, stroke_rgba, lw, dark_bg, pt_scale, canvas_h,
                            )
                        if geom_key not in ("line", "chart"):
                            text_dark = _is_dark(fill_rgba) if fill_rgba is not None else dark_bg
                            text_fg = (0.97, 0.98, 0.99, 1.0) if text_dark else (0.12, 0.16, 0.23, 1.0)
                            paras = shape.get("paragraphs")
                            if paras is None:
                                paras = shape.get("text")
                            pad_x = min(8.0 * (canvas_w / 1600.0), rect.size.width * 0.03)
                            pad_y = min(4.0 * (canvas_h / 900.0), rect.size.height * 0.04)
                            _draw_paragraphs(
                                ctx, color_space, _inset_rect(rect, pad_x, pad_y), paras,
                                default_color=text_fg, pt_scale=pt_scale, canvas_h=canvas_h,
                            )
                finally:
                    if has_xform:
                        _cg.CGContextRestoreGState(ctx)

            if not has_full_bg:
                _draw_slide_badge(
                    ctx,
                    color_space,
                    canvas_w,
                    canvas_h,
                    pt_scale,
                    spec.get("number"),
                    spec.get("total"),
                    dark_bg,
                    pill=False,
                )

        footer_note = spec.get("footerNote")
        if footer_note:
            _draw_footer_note(ctx, color_space, canvas_w, canvas_h, pt_scale, footer_note, dark_bg)

        cg_image = _cg.CGBitmapContextCreateImage(ctx)
        if not cg_image:
            raise RuntimeError("Could not capture rendered slide image")
        _write_cgimage_png(cg_image, out_png_path)
        return (canvas_w, canvas_h)
    finally:
        _cf_release(cg_image, ctx, color_space)
