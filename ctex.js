/* Godot compressed texture (.ctex / Godot 4 .stex) reader.
 *
 * The container starts with "GST2" and is written by
 * ResourceImporterTexture::_save_ctex in the Godot source. Embedded image data
 * is either a list of length-prefixed PNG/WebP mip levels, a single Basis
 * Universal blob, or the raw bytes of an Image in one of the Image::Format
 * layouts.
 */
(function (root) {
  "use strict";

  var DATA_FORMATS = ["Raw image data", "PNG", "WebP", "Basis Universal"];

  // Image::Format order from core/io/image.h.
  var IMAGE_FORMATS = [
    "Lum8", "LumAlpha8", "Red8", "RedGreen", "RGB8", "RGBA8",
    "RGBA4444", "RGB565", "RFloat", "RGFloat", "RGBFloat", "RGBAFloat",
    "RHalf", "RGHalf", "RGBHalf", "RGBAHalf", "RGBE9995",
    "DXT1 RGB8", "DXT3 RGBA8", "DXT5 RGBA8", "RGTC Red8", "RGTC RedGreen8",
    "BPTC_RGBA", "BPTC_RGBF", "BPTC_RGBFU",
    "ETC", "ETC2_R11", "ETC2_R11S", "ETC2_RG11", "ETC2_RG11S",
    "ETC2_RGB8", "ETC2_RGBA8", "ETC2_RGB8A1", "ETC2_RA_AS_RG",
    "DXT5_RA_AS_RG", "ASTC_4x4", "ASTC_4x4_HDR", "ASTC_8x8", "ASTC_8x8_HDR",
    "R16", "RG16", "RGB16", "RGBA16", "R16Int", "RG16Int", "RGB16Int",
    "RGBA16Int", "ASTC_6x6", "ASTC_6x6_HDR"
  ];

  // Image::Format index -> { pixel, block, minW, minH, shift } where shift
  // mirrors Image::get_format_pixels_shifted(): "half", "quarter", "astc6".
  var FORMAT_INFO = [
    { pixel: 1 }, { pixel: 2 }, { pixel: 1 }, { pixel: 2 }, { pixel: 3 },
    { pixel: 4 }, { pixel: 2 }, { pixel: 2 }, { pixel: 4 }, { pixel: 8 },
    { pixel: 12 }, { pixel: 16 }, { pixel: 2 }, { pixel: 4 }, { pixel: 6 },
    { pixel: 8 }, { pixel: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4, shift: "half" },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4, shift: "half" },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4, shift: "half" },
    { pixel: 1, block: 4, minW: 4, minH: 4, shift: "half" },
    { pixel: 1, block: 4, minW: 4, minH: 4, shift: "half" },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4, shift: "half" },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4, shift: "half" },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 4, minW: 4, minH: 4 },
    { pixel: 1, block: 8, minW: 8, minH: 8, shift: "quarter" },
    { pixel: 1, block: 8, minW: 8, minH: 8, shift: "quarter" },
    { pixel: 2 }, { pixel: 4 }, { pixel: 6 }, { pixel: 8 },
    { pixel: 2 }, { pixel: 4 }, { pixel: 6 }, { pixel: 8 },
    { pixel: 1, block: 6, minW: 6, minH: 6, shift: "astc6" },
    { pixel: 1, block: 6, minW: 6, minH: 6, shift: "astc6" }
  ];

  var FLAG_BITS = [
    { bit: 22, name: "streamable" },
    { bit: 23, name: "has mipmaps" },
    { bit: 24, name: "detect 3D" },
    { bit: 26, name: "detect normal" },
    { bit: 27, name: "detect roughness" }
  ];

  var HEADER_SIZE = 52;
  var MAX_MIPMAPS = 32;

  function fail(message) {
    throw new Error(message);
  }

  function imageFormatName(format) {
    return IMAGE_FORMATS[format] || "Unknown format " + format;
  }

  function dataFormatName(format) {
    return DATA_FORMATS[format] || "Unknown data format " + format;
  }

  function formatInfo(format) {
    var info = FORMAT_INFO[format];
    if (!info) return { pixel: 1, block: 1, minW: 1, minH: 1 };
    return {
      pixel: info.pixel || 1,
      block: info.block || 1,
      minW: info.minW || 1,
      minH: info.minH || 1,
      shift: info.shift || null
    };
  }

  function shiftedSize(info, pixels) {
    if (info.shift === "half") return Math.floor(pixels / 2);
    if (info.shift === "quarter") return Math.floor(pixels / 4);
    if (info.shift === "astc6") return Math.floor((pixels * 4) / 9);
    return pixels;
  }

  function isDecodable(format) {
    // Renderable Image::Format values: byte, 16-bit, float, half and RGBE.
    // VRAM-compressed formats need a block decoder and are metadata-only here.
    return (format >= 0 && format <= 16) || (format >= 39 && format <= 48);
  }

  function computeRawLevels(width, height, format, extraMipmaps) {
    var info = formatInfo(format);
    var levels = [];
    var w = width;
    var h = height;
    var offset = 0;

    for (var i = 0; i <= extraMipmaps; i++) {
      var bw = w % info.block ? w + info.block - (w % info.block) : w;
      var bh = h % info.block ? h + info.block - (h % info.block) : h;
      var size = shiftedSize(info, bw * bh * info.pixel);
      levels.push({ index: i, width: w, height: h, offset: offset, size: size });
      offset += size;
      w = Math.max(info.minW, Math.floor(w / 2));
      h = Math.max(info.minH, Math.floor(h / 2));
    }

    return { levels: levels, size: offset };
  }

  function ascii(bytes, start, length) {
    var text = "";
    for (var i = 0; i < length; i++) {
      var code = bytes[start + i];
      text += code >= 32 && code < 127 ? String.fromCharCode(code) : "\u00b7";
    }
    return text;
  }

  function parse(buffer) {
    var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    var length = bytes.length;

    if (length < 4) fail("File is too short to be a Godot compressed texture.");
    var magic = ascii(bytes, 0, 4);
    if (magic === "GDST") {
      fail("This is a Godot 3 .stex texture (GDST). Only Godot 4 GST2 textures (.ctex or .stex) are supported.");
    }
    if (magic !== "GST2") {
      fail('Not a Godot compressed texture: expected "GST2" at the start, found "' + magic + '".');
    }
    if (length < HEADER_SIZE) {
      fail("File ends before the complete " + HEADER_SIZE + "-byte CTEX header.");
    }

    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var version = view.getUint32(4, true);
    var logicalWidth = view.getUint32(8, true);
    var logicalHeight = view.getUint32(12, true);
    var flags = view.getUint32(16, true);
    var mipmapLimit = view.getUint32(20, true);
    var reserved = [view.getUint32(24, true), view.getUint32(28, true), view.getUint32(32, true)];
    var dataFormat = view.getUint32(36, true);
    var width = view.getUint16(40, true);
    var height = view.getUint16(42, true);
    var mipmapCount = view.getUint32(44, true);
    var imageFormat = view.getUint32(48, true);

    var warning = null;
    if (version > 1) {
      warning = "This file declares CTEX version " + version + "; Godot only knows version 1, so newer fields may be misread.";
    }
    if (!width || !height) fail("The image header reports a zero width or height.");
    if (mipmapCount > MAX_MIPMAPS) {
      fail("The image header claims " + mipmapCount + " extra mipmaps, which is not plausible.");
    }
    if (dataFormat > 3) fail("Unknown embedded data format " + dataFormat + ".");

    var levels = [];
    var payloadEnd = HEADER_SIZE;
    var previewKind = "unsupported";

    if (dataFormat === 1 || dataFormat === 2) {
      var mime = dataFormat === 1 ? "image/png" : "image/webp";
      var cursor = HEADER_SIZE;
      for (var i = 0; i <= mipmapCount; i++) {
        if (cursor + 4 > length) fail("File ends while reading the size of mip level " + i + ".");
        var size = view.getUint32(cursor, true);
        cursor += 4;
        if (cursor + size > length) {
          fail("Mip level " + i + " needs " + size + " bytes, but the file ends first. The file may be truncated.");
        }
        levels.push({
          index: i,
          width: Math.max(1, Math.floor(width / Math.pow(2, i))),
          height: Math.max(1, Math.floor(height / Math.pow(2, i))),
          offset: cursor,
          size: size,
          mime: mime,
          kind: dataFormat === 1 ? "png" : "webp"
        });
        cursor += size;
      }
      payloadEnd = cursor;
      previewKind = dataFormat === 1 ? "png" : "webp";
    } else if (dataFormat === 3) {
      if (length < HEADER_SIZE + 4) fail("File ends while reading the Basis Universal payload size.");
      var basisSize = view.getUint32(HEADER_SIZE, true);
      payloadEnd = HEADER_SIZE + 4 + basisSize;
      if (payloadEnd > length) {
        fail("The Basis Universal payload needs " + basisSize + " bytes, but the file ends first. The file may be truncated.");
      }
      levels.push({
        index: 0,
        width: width,
        height: height,
        offset: HEADER_SIZE + 4,
        size: basisSize,
        kind: "basis"
      });
      previewKind = "basis";
    } else {
      if (!FORMAT_INFO[imageFormat]) {
        warning = (warning ? warning + " " : "") +
          "Unknown image format " + imageFormat + "; the payload cannot be split into mip levels.";
        levels.push({ index: 0, width: width, height: height, offset: HEADER_SIZE, size: length - HEADER_SIZE, kind: "unknown" });
        payloadEnd = length;
      } else {
        var raw = computeRawLevels(width, height, imageFormat, mipmapCount);
        payloadEnd = HEADER_SIZE + raw.size;
        if (payloadEnd > length) {
          fail("The raw image data needs " + raw.size + " bytes, but only " + (length - HEADER_SIZE) + " remain. The file may be truncated.");
        }
        raw.levels.forEach(function (level) {
          level.offset += HEADER_SIZE;
          level.kind = "raw";
          levels.push(level);
        });
        previewKind = isDecodable(imageFormat) ? "raw" : "compressed";
      }
    }

    var knownMask = 0;
    var knownFlags = [];
    FLAG_BITS.forEach(function (flag) {
      knownMask |= 1 << flag.bit;
      if (flags & (1 << flag.bit)) knownFlags.push(flag.name);
    });

    return {
      header: {
        magic: magic,
        version: version,
        logicalWidth: logicalWidth,
        logicalHeight: logicalHeight,
        flags: flags,
        mipmapLimit: mipmapLimit,
        reserved: reserved,
        dataFormat: dataFormat,
        dataFormatName: dataFormatName(dataFormat),
        width: width,
        height: height,
        mipmapCount: mipmapCount,
        imageFormat: imageFormat,
        imageFormatName: imageFormatName(imageFormat)
      },
      flags: {
        value: flags,
        names: knownFlags,
        unknown: (flags & ~knownMask) >>> 0
      },
      levels: levels,
      payloadEnd: payloadEnd,
      trailing: length - payloadEnd,
      previewKind: previewKind,
      warning: warning
    };
  }

  function clampUnit(value) {
    if (!isFinite(value) || value <= 0) return 0;
    if (value >= 1) return 255;
    return Math.round(value * 255);
  }

  function halfToFloat(half) {
    var sign = half & 0x8000 ? -1 : 1;
    var exponent = (half >> 10) & 0x1f;
    var fraction = half & 0x3ff;
    if (exponent === 0) return sign * Math.pow(2, -14) * (fraction / 1024);
    if (exponent === 31) return fraction ? NaN : sign * Infinity;
    return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
  }

  function readPixel(view, offset, format, out) {
    var value, r, g, b, a, exponent, scale;

    switch (format) {
      case 0: // Lum8
        value = view.getUint8(offset);
        out[0] = out[1] = out[2] = value;
        out[3] = 255;
        break;
      case 1: // LumAlpha8
        value = view.getUint8(offset);
        out[0] = out[1] = out[2] = value;
        out[3] = view.getUint8(offset + 1);
        break;
      case 2: // Red8
        out[0] = view.getUint8(offset);
        out[1] = out[2] = 0;
        out[3] = 255;
        break;
      case 3: // RedGreen8
        out[0] = view.getUint8(offset);
        out[1] = view.getUint8(offset + 1);
        out[2] = 0;
        out[3] = 255;
        break;
      case 4: // RGB8
        out[0] = view.getUint8(offset);
        out[1] = view.getUint8(offset + 1);
        out[2] = view.getUint8(offset + 2);
        out[3] = 255;
        break;
      case 5: // RGBA8
        out[0] = view.getUint8(offset);
        out[1] = view.getUint8(offset + 1);
        out[2] = view.getUint8(offset + 2);
        out[3] = view.getUint8(offset + 3);
        break;
      case 6: // RGBA4444
        value = view.getUint16(offset, true);
        out[0] = ((value >> 12) & 0xf) * 17;
        out[1] = ((value >> 8) & 0xf) * 17;
        out[2] = ((value >> 4) & 0xf) * 17;
        out[3] = (value & 0xf) * 17;
        break;
      case 7: // RGB565
        value = view.getUint16(offset, true);
        out[0] = Math.round(((value >> 11) & 0x1f) * 255 / 31);
        out[1] = Math.round(((value >> 5) & 0x3f) * 255 / 63);
        out[2] = Math.round((value & 0x1f) * 255 / 31);
        out[3] = 255;
        break;
      case 8: // RFloat
        out[0] = clampUnit(view.getFloat32(offset, true));
        out[1] = out[2] = 0;
        out[3] = 255;
        break;
      case 9: // RGFloat
        out[0] = clampUnit(view.getFloat32(offset, true));
        out[1] = clampUnit(view.getFloat32(offset + 4, true));
        out[2] = 0;
        out[3] = 255;
        break;
      case 10: // RGBFloat
        out[0] = clampUnit(view.getFloat32(offset, true));
        out[1] = clampUnit(view.getFloat32(offset + 4, true));
        out[2] = clampUnit(view.getFloat32(offset + 8, true));
        out[3] = 255;
        break;
      case 11: // RGBAFloat
        out[0] = clampUnit(view.getFloat32(offset, true));
        out[1] = clampUnit(view.getFloat32(offset + 4, true));
        out[2] = clampUnit(view.getFloat32(offset + 8, true));
        out[3] = clampUnit(view.getFloat32(offset + 12, true));
        break;
      case 12: // RHalf
        out[0] = clampUnit(halfToFloat(view.getUint16(offset, true)));
        out[1] = out[2] = 0;
        out[3] = 255;
        break;
      case 13: // RGHalf
        out[0] = clampUnit(halfToFloat(view.getUint16(offset, true)));
        out[1] = clampUnit(halfToFloat(view.getUint16(offset + 2, true)));
        out[2] = 0;
        out[3] = 255;
        break;
      case 14: // RGBHalf
        out[0] = clampUnit(halfToFloat(view.getUint16(offset, true)));
        out[1] = clampUnit(halfToFloat(view.getUint16(offset + 2, true)));
        out[2] = clampUnit(halfToFloat(view.getUint16(offset + 4, true)));
        out[3] = 255;
        break;
      case 15: // RGBAHalf
        out[0] = clampUnit(halfToFloat(view.getUint16(offset, true)));
        out[1] = clampUnit(halfToFloat(view.getUint16(offset + 2, true)));
        out[2] = clampUnit(halfToFloat(view.getUint16(offset + 4, true)));
        out[3] = clampUnit(halfToFloat(view.getUint16(offset + 6, true)));
        break;
      case 16: // RGBE9995
        value = view.getUint32(offset, true);
        r = value & 0x1ff;
        g = (value >>> 9) & 0x1ff;
        b = (value >>> 18) & 0x1ff;
        exponent = value >>> 27;
        scale = Math.pow(2, exponent - 24);
        out[0] = clampUnit(r * scale);
        out[1] = clampUnit(g * scale);
        out[2] = clampUnit(b * scale);
        out[3] = 255;
        break;
      case 39: // R16
        out[0] = Math.round(view.getUint16(offset, true) * 255 / 65535);
        out[1] = out[2] = 0;
        out[3] = 255;
        break;
      case 40: // RG16
        out[0] = Math.round(view.getUint16(offset, true) * 255 / 65535);
        out[1] = Math.round(view.getUint16(offset + 2, true) * 255 / 65535);
        out[2] = 0;
        out[3] = 255;
        break;
      case 41: // RGB16
        out[0] = Math.round(view.getUint16(offset, true) * 255 / 65535);
        out[1] = Math.round(view.getUint16(offset + 2, true) * 255 / 65535);
        out[2] = Math.round(view.getUint16(offset + 4, true) * 255 / 65535);
        out[3] = 255;
        break;
      case 42: // RGBA16
        out[0] = Math.round(view.getUint16(offset, true) * 255 / 65535);
        out[1] = Math.round(view.getUint16(offset + 2, true) * 255 / 65535);
        out[2] = Math.round(view.getUint16(offset + 4, true) * 255 / 65535);
        out[3] = Math.round(view.getUint16(offset + 6, true) * 255 / 65535);
        break;
      case 43: // R16Int
        out[0] = clampUnit(view.getUint16(offset, true) / 65535);
        out[1] = out[2] = 0;
        out[3] = 255;
        break;
      case 44: // RG16Int
        out[0] = clampUnit(view.getUint16(offset, true) / 65535);
        out[1] = clampUnit(view.getUint16(offset + 2, true) / 65535);
        out[2] = 0;
        out[3] = 255;
        break;
      case 45: // RGB16Int
        out[0] = clampUnit(view.getUint16(offset, true) / 65535);
        out[1] = clampUnit(view.getUint16(offset + 2, true) / 65535);
        out[2] = clampUnit(view.getUint16(offset + 4, true) / 65535);
        out[3] = 255;
        break;
      case 46: // RGBA16Int
        out[0] = clampUnit(view.getUint16(offset, true) / 65535);
        out[1] = clampUnit(view.getUint16(offset + 2, true) / 65535);
        out[2] = clampUnit(view.getUint16(offset + 4, true) / 65535);
        out[3] = clampUnit(view.getUint16(offset + 6, true) / 65535);
        break;
      default:
        out[0] = out[1] = out[2] = 0;
        out[3] = 0;
    }
  }

  function decodeRaw(bytes, level, format, maxPixels) {
    if (!isDecodable(format)) return null;

    var info = formatInfo(format);
    var sourceWidth = level.width;
    var sourceHeight = level.height;
    var limit = maxPixels || 4000000;
    var step = 1;
    if (sourceWidth * sourceHeight > limit) {
      step = Math.ceil(Math.sqrt(sourceWidth * sourceHeight / limit));
    }

    var width = Math.max(1, Math.ceil(sourceWidth / step));
    var height = Math.max(1, Math.ceil(sourceHeight / step));
    var data = new Uint8ClampedArray(width * height * 4);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var pixel = [0, 0, 0, 0];

    for (var y = 0; y < height; y++) {
      var sourceY = Math.min(sourceHeight - 1, y * step);
      for (var x = 0; x < width; x++) {
        var sourceX = Math.min(sourceWidth - 1, x * step);
        readPixel(view, level.offset + (sourceY * sourceWidth + sourceX) * info.pixel, format, pixel);
        var target = (y * width + x) * 4;
        data[target] = pixel[0];
        data[target + 1] = pixel[1];
        data[target + 2] = pixel[2];
        data[target + 3] = pixel[3];
      }
    }

    return {
      width: width,
      height: height,
      data: data,
      scaled: step > 1,
      step: step,
      sourceWidth: sourceWidth,
      sourceHeight: sourceHeight
    };
  }

  root.CTEX = {
    parse: parse,
    decodeRaw: decodeRaw,
    isDecodable: isDecodable,
    imageFormatName: imageFormatName,
    dataFormatName: dataFormatName
  };
})(typeof window !== "undefined" ? window : globalThis);
