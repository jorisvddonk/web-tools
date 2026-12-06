/* Godot audio resource readers.
 *
 * Godot 4 imports audio into binary RSRC resources:
 *   .mp3str           -> AudioStreamMP3, with a complete MP3 stream in `data`
 *   .sample           -> AudioStreamWAV, with PCM, IMA ADPCM or QOA data
 *   .oggvorbisstr     -> AudioStreamOggVorbis (not handled here)
 *
 * The readers below parse just enough of the binary resource format to reach
 * the main resource's properties. WAV conversion then uses the browser's audio
 * decoder or the small QOA / IMA ADPCM decoders included here.
 */
(function (root) {
  "use strict";

  var VARIANT_NIL = 1;
  var VARIANT_BOOL = 2;
  var VARIANT_INT = 3;
  var VARIANT_FLOAT = 4;
  var VARIANT_STRING = 5;
  var VARIANT_INT64 = 40;
  var VARIANT_DOUBLE = 41;

  var SAMPLE_FORMATS = ["8-bit PCM", "16-bit PCM", "IMA ADPCM", "QOA"];
  var LOOP_MODES = ["disabled", "forward", "ping-pong", "backward"];

  var QOA_DEQUANT = [
    [1, -1, 3, -3, 5, -5, 7, -7],
    [5, -5, 18, -18, 32, -32, 49, -49],
    [16, -16, 53, -53, 95, -95, 147, -147],
    [34, -34, 113, -113, 203, -203, 315, -315],
    [63, -63, 210, -210, 378, -378, 588, -588],
    [104, -104, 345, -345, 621, -621, 966, -966],
    [158, -158, 528, -528, 950, -950, 1477, -1477],
    [228, -228, 760, -760, 1368, -1368, 2128, -2128],
    [316, -316, 1053, -1053, 1895, -1895, 2947, -2947],
    [422, -422, 1405, -1405, 2529, -2529, 3934, -3934],
    [548, -548, 1828, -1828, 3290, -3290, 5117, -5117],
    [696, -696, 2320, -2320, 4176, -4176, 6496, -6496],
    [868, -868, 2893, -2893, 5207, -5207, 8099, -8099],
    [1064, -1064, 3548, -3548, 6386, -6386, 9933, -9933],
    [1286, -1286, 4288, -4288, 7718, -7718, 12005, -12005],
    [1536, -1536, 5120, -5120, 9216, -9216, 14336, -14336]
  ];

  var IMA_STEP_TABLE = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37,
    41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173,
    190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
    724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
    2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484,
    7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818,
    18500, 20350, 22385, 24623, 27086, 29794, 32767
  ];

  var IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

  var OGG_CRC_TABLE = (function () {
    var table = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var value = i << 24;
      for (var bit = 0; bit < 8; bit++) {
        value = (value & 0x80000000) ? ((value << 1) ^ 0x04c11db7) : (value << 1);
      }
      table[i] = value >>> 0;
    }
    return table;
  })();

  function oggCrc(bytes) {
    var crc = 0;
    for (var i = 0; i < bytes.length; i++) {
      crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
    }
    return crc >>> 0;
  }

  function fail(message) {
    throw new Error(message);
  }

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    return new Uint8Array(input);
  }

  function ascii(bytes, start, length) {
    var text = "";
    for (var i = 0; i < length; i++) {
      var code = bytes[start + i];
      text += code >= 32 && code < 127 ? String.fromCharCode(code) : ".";
    }
    return text;
  }

  function decodeUtf8(bytes, start, length) {
    var end = start + length;
    while (end > start && bytes[end - 1] === 0) end--;
    return new TextDecoder().decode(bytes.subarray(start, end));
  }

  function formatBytes(value) {
    if (!isFinite(value)) return "-";
    if (value < 1024) return value + " B";
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KiB";
    return (value / (1024 * 1024)).toFixed(2) + " MiB";
  }

  function formatDuration(seconds) {
    if (!isFinite(seconds) || seconds < 0) return "-";
    var total = Math.round(seconds * 1000);
    var ms = total % 1000;
    var whole = Math.floor(total / 1000);
    var s = whole % 60;
    var m = Math.floor(whole / 60) % 60;
    var h = Math.floor(whole / 3600);
    function pad(number, width) {
      return String(number).padStart(width, "0");
    }
    if (h) return h + ":" + pad(m, 2) + ":" + pad(s, 2) + "." + pad(ms, 3);
    return m + ":" + pad(s, 2) + "." + pad(ms, 3);
  }

  /* ---------------------------------------------------------------- RSRC */

  function parseBinaryResource(input) {
    var bytes = toBytes(input);
    var length = bytes.length;
    if (length < 8) fail("File is too short to be a Godot binary resource.");
    if (ascii(bytes, 0, 4) === "RSCC") {
      fail("Compressed binary resources (RSCC) are not supported. Import the audio again without compress mode.");
    }
    if (ascii(bytes, 0, 4) !== "RSRC") {
      fail('Not a Godot binary resource: expected "RSRC".');
    }

    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var bigEndian = view.getUint32(4, true) !== 0;
    var little = !bigEndian;
    var pos = 8;

    function need(count) {
      if (pos + count > length) fail("Unexpected end of the Godot binary resource.");
    }
    function u8() { need(1); return view.getUint8(pos++); }
    function u16() { need(2); var value = view.getUint16(pos, little); pos += 2; return value; }
    function u32() { need(4); var value = view.getUint32(pos, little); pos += 4; return value; }
    function i32() { need(4); var value = view.getInt32(pos, little); pos += 4; return value; }
    function f32() { need(4); var value = view.getFloat32(pos, little); pos += 4; return value; }
    function f64() { need(8); var value = view.getFloat64(pos, little); pos += 8; return value; }
    function u64() {
      need(8);
      if (typeof view.getBigUint64 === "function") {
        var big = view.getBigUint64(pos, little);
        pos += 8;
        return big;
      }
      var lo = view.getUint32(little ? pos : pos + 4, little);
      var hi = view.getUint32(little ? pos + 4 : pos, little);
      pos += 8;
      return (BigInt(hi) << 32n) | BigInt(lo);
    }
    function ustring() {
      var size = u32();
      if (!size) return "";
      need(size);
      var text = decodeUtf8(bytes, pos, size);
      pos += size;
      return text;
    }
    function align4(count) {
      var extra = 4 - (count % 4);
      if (extra < 4) pos += extra;
    }

    var useReal64 = u32() !== 0;
    var verMajor = u32();
    var verMinor = u32();
    var verFormat = u32();
    var type = ustring();
    var importmdOffset = u64();
    var flags = u32();
    var realIsDouble = (flags & 4) !== 0 || useReal64;
    var uid = u64();
    if (flags & 8) ustring();
    for (var reserved = 0; reserved < 11; reserved++) u32();

    var stringCount = u32();
    var strings = [];
    for (var i = 0; i < stringCount; i++) strings.push(ustring());

    var externalCount = u32();
    for (var e = 0; e < externalCount; e++) {
      ustring();
      ustring();
      if (flags & 2) u64();
    }

    var internalCount = u32();
    var internal = [];
    for (var r = 0; r < internalCount; r++) {
      internal.push({ path: ustring(), offset: Number(u64()) });
    }
    if (!internal.length) fail("The binary resource has no internal resources.");

    function real() {
      return realIsDouble ? f64() : f32();
    }

    function stringRef() {
      var id = u32();
      if (id & 0x80000000) {
        var size = id & 0x7fffffff;
        if (!size) return "";
        need(size);
        var text = decodeUtf8(bytes, pos, size);
        pos += size;
        return text;
      }
      return strings[id] || "";
    }

    function parseVariant() {
      var variantType = u32();
      switch (variantType) {
        case VARIANT_NIL:
          return null;
        case VARIANT_BOOL:
          return u32() !== 0;
        case VARIANT_INT:
          return i32();
        case VARIANT_INT64:
          return view.getBigInt64(pos, little);
        case VARIANT_FLOAT:
          return real();
        case VARIANT_DOUBLE:
          return f64();
        case VARIANT_STRING:
        case 44: // StringName
          return ustring();
        case 10: // Vector2
          return [real(), real()];
        case 11: // Rect2
          return [real(), real(), real(), real()];
        case 12: // Vector3
          return [real(), real(), real()];
        case 13: // Plane
          return [real(), real(), real(), real()];
        case 14: // Quaternion
          return [real(), real(), real(), real()];
        case 15: // AABB
          return [real(), real(), real(), real(), real(), real()];
        case 16: // Basis
          return [real(), real(), real(), real(), real(), real(), real(), real(), real()];
        case 17: // Transform3D
          return [real(), real(), real(), real(), real(), real(), real(), real(), real(), real(), real(), real()];
        case 18: // Transform2D
          return [real(), real(), real(), real(), real(), real()];
        case 20: // Color: always single precision
          return [f32(), f32(), f32(), f32()];
        case 22: { // NodePath
          var nameCount = u16();
          var subCount = u16();
          var absolute = (subCount & 0x8000) !== 0;
          subCount &= 0x7fff;
          if (verFormat < 3) subCount++;
          var names = [], subnames = [];
          for (var n = 0; n < nameCount; n++) names.push(stringRef());
          for (var s = 0; s < subCount; s++) subnames.push(stringRef());
          return { names: names, subnames: subnames, absolute: absolute };
        }
        case 23: // RID
          return u32();
        case 24: { // Object
          var objectType = u32();
          if (objectType === 0) return null;
          if (objectType === 1) return { external: { type: ustring(), path: ustring() } };
          if (objectType === 2) return { internal: u32() };
          if (objectType === 3) return { externalIndex: u32() };
          fail("Unknown object type " + objectType + " in the binary resource.");
          break;
        }
        case 26: { // Dictionary
          var dictLength = u32() & 0x7fffffff;
          var dict = {};
          for (var d = 0; d < dictLength; d++) {
            var key = parseVariant();
            dict[String(key)] = parseVariant();
          }
          return dict;
        }
        case 30: { // Array
          var arrayLength = u32() & 0x7fffffff;
          var array = [];
          for (var a = 0; a < arrayLength; a++) array.push(parseVariant());
          return array;
        }
        case 31: { // PackedByteArray
          var byteLength = u32();
          need(byteLength);
          var arrayBytes = bytes.subarray(pos, pos + byteLength);
          pos += byteLength;
          align4(byteLength);
          return arrayBytes;
        }
        case 32: { // PackedInt32Array
          var intCount = u32();
          var ints = [];
          for (var ii = 0; ii < intCount; ii++) ints.push(i32());
          return ints;
        }
        case 33: { // PackedFloat32Array
          var floatCount = u32();
          var floats = [];
          for (var fi = 0; fi < floatCount; fi++) floats.push(f32());
          return floats;
        }
        case 34: { // PackedStringArray
          var stringLength = u32();
          var stringArray = [];
          for (var si = 0; si < stringLength; si++) stringArray.push(ustring());
          return stringArray;
        }
        case 35: { // PackedVector3Array
          var vectorCount = u32();
          var vectors = [];
          for (var vi = 0; vi < vectorCount; vi++) vectors.push([real(), real(), real()]);
          return vectors;
        }
        case 36: { // PackedColorArray
          var colorCount = u32();
          var colors = [];
          for (var ci = 0; ci < colorCount; ci++) colors.push([f32(), f32(), f32(), f32()]);
          return colors;
        }
        case 37: { // PackedVector2Array
          var vector2Count = u32();
          var vectors2 = [];
          for (var v2 = 0; v2 < vector2Count; v2++) vectors2.push([real(), real()]);
          return vectors2;
        }
        case 40: // int64
          var int64Value = view.getBigInt64(pos, little);
          pos += 8;
          return int64Value;
        case 41: // double
          return f64();
        case 42: // Callable
        case 43: // Signal
          return null;
        case 45: // Vector2i
          return [i32(), i32()];
        case 46: // Rect2i
          return [i32(), i32(), i32(), i32()];
        case 47: // Vector3i
          return [i32(), i32(), i32()];
        case 48: { // PackedInt64Array
          var int64Count = u32();
          var int64s = [];
          for (var i64 = 0; i64 < int64Count; i64++) {
            int64s.push(view.getBigInt64(pos, little));
            pos += 8;
          }
          return int64s;
        }
        case 49: { // PackedFloat64Array
          var doubleCount = u32();
          var doubles = [];
          for (var d64 = 0; d64 < doubleCount; d64++) doubles.push(f64());
          return doubles;
        }
        case 50: // Vector4
          return [real(), real(), real(), real()];
        case 51: // Vector4i
          return [i32(), i32(), i32(), i32()];
        case 52: // Projection
          return [real(), real(), real(), real(), real(), real(), real(), real(), real(), real(), real(), real(), real(), real(), real(), real()];
        case 53: { // PackedVector4Array
          var vector4Count = u32();
          var vectors4 = [];
          for (var v4 = 0; v4 < vector4Count; v4++) vectors4.push([real(), real(), real(), real()]);
          return vectors4;
        }
        default:
          fail("Unsupported variant type " + variantType + " in the binary resource.");
      }
    }

    var internalResources = [];
    for (var resourceIndex = 0; resourceIndex < internal.length; resourceIndex++) {
      pos = internal[resourceIndex].offset;
      var resourceType = ustring();
      var propertyCount = u32();
      var properties = {};
      for (var p = 0; p < propertyCount; p++) {
        var propertyName = stringRef();
        properties[propertyName] = parseVariant();
      }
      internalResources.push({
        path: internal[resourceIndex].path,
        type: resourceType,
        properties: properties
      });
    }

    var mainResource = internalResources[internalResources.length - 1];
    return {
      magic: "RSRC",
      version: verMajor + "." + verMinor,
      formatVersion: verFormat,
      headerType: type,
      resourceType: mainResource.type,
      properties: mainResource.properties,
      internal: internalResources,
      uid: uid,
      byteLength: length
    };
  }

  /* --------------------------------------------------------------- QOA */

  function clampS16(value) {
    return value < -32768 ? -32768 : value > 32767 ? 32767 : value;
  }

  function decodeQoa(input) {
    var data = toBytes(input);
    var view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (data.length < 16 || view.getUint32(0, false) !== 0x716f6166) {
      fail("Not a QOA stream (missing qoaf magic).");
    }
    var totalSamples = view.getUint32(4, false);
    var firstFrame = view.getBigUint64(8, false);
    var channels = Number((firstFrame >> 56n) & 0xffn);
    var sampleRate = Number((firstFrame >> 32n) & 0xffffffn);
    if (!totalSamples || !channels || channels > 8 || !sampleRate) {
      fail("Invalid QOA header.");
    }

    var frameLen = 256 * 20;
    var frameCount = Math.ceil(totalSamples / frameLen);
    var output = new Int16Array(frameCount * frameLen * channels);
    var pos = 8;
    var sampleIndex = 0;

    while (sampleIndex < totalSamples) {
      var frameStart = pos;
      if (pos + 8 > data.length) fail("QOA frame header is truncated.");
      var frameHeader = view.getBigUint64(pos, false);
      pos += 8;
      var frameChannels = Number((frameHeader >> 56n) & 0xffn);
      var frameRate = Number((frameHeader >> 32n) & 0xffffffn);
      var frameSamples = Number((frameHeader >> 16n) & 0xffffn);
      var frameSize = Number(frameHeader & 0xffffn);
      if (frameChannels !== channels || frameRate !== sampleRate) {
        fail("QOA frames disagree about channels or sample rate.");
      }
      var headerSize = 8 + 16 * channels;
      if (frameSize < headerSize || frameStart + frameSize > data.length) {
        fail("QOA frame is truncated.");
      }

      var lms = [];
      for (var c = 0; c < channels; c++) {
        if (pos + 16 > frameStart + frameSize) fail("QOA LMS state is truncated.");
        var historyBits = view.getBigUint64(pos, false);
        pos += 8;
        var weightBits = view.getBigUint64(pos, false);
        pos += 8;
        var history = [], weights = [];
        for (var h = 0; h < 4; h++) {
          history.push(Number(BigInt.asIntN(16, historyBits >> BigInt(48 - h * 16))));
          weights.push(Number(BigInt.asIntN(16, weightBits >> BigInt(48 - h * 16))));
        }
        lms.push({ history: history, weights: weights });
      }

      var base = sampleIndex * channels;
      for (var s = 0; s < frameSamples; s += 20) {
        for (var ch = 0; ch < channels; ch++) {
          if (pos + 8 > frameStart + frameSize) fail("QOA slice is truncated.");
          var slice = view.getBigUint64(pos, false);
          pos += 8;
          var scalefactor = Number((slice >> 60n) & 0xfn);
          var state = lms[ch];
          var limit = Math.min(s + 20, frameSamples);
          for (var i = 0; i < limit - s; i++) {
            var predicted = 0;
            for (var k = 0; k < 4; k++) predicted += state.weights[k] * state.history[k];
            predicted = Math.floor(predicted / 8192);
            var quantized = Number((slice >> BigInt(57 - i * 3)) & 7n);
            var dequantized = QOA_DEQUANT[scalefactor][quantized];
            var reconstructed = clampS16(predicted + dequantized);
            output[base + (s + i) * channels + ch] = reconstructed;
            var delta = dequantized >> 4;
            for (var w = 0; w < 4; w++) {
              state.weights[w] += state.history[w] < 0 ? -delta : delta;
            }
            state.history[0] = state.history[1];
            state.history[1] = state.history[2];
            state.history[2] = state.history[3];
            state.history[3] = reconstructed;
          }
        }
      }

      if (pos !== frameStart + frameSize) fail("QOA frame size does not match its slices.");
      sampleIndex += frameSamples;
    }

    return {
      channels: channels,
      sampleRate: sampleRate,
      samples: totalSamples,
      pcm: output.subarray(0, totalSamples * channels)
    };
  }

  /* ---------------------------------------------------------- IMA ADPCM */

  function decodeImaAdpcm(input, channels) {
    var data = toBytes(input);
    var frameCount = channels === 2 ? data.length : data.length * 2;
    var output = new Int16Array(frameCount * channels);
    var stepIndex = [0, 0];
    var predictor = [0, 0];

    for (var frame = 0; frame < frameCount; frame++) {
      for (var ch = 0; ch < channels; ch++) {
        var byteIndex = channels === 2 ? ((frame >> 1) * 2 + ch) : (frame >> 1);
        if (byteIndex >= data.length) {
          output[frame * channels + ch] = predictor[ch];
          continue;
        }
        var value = data[byteIndex];
        var nibble = (frame & 1) ? (value >> 4) : (value & 0xf);
        var step = IMA_STEP_TABLE[stepIndex[ch]];
        stepIndex[ch] += IMA_INDEX_TABLE[nibble];
        if (stepIndex[ch] < 0) stepIndex[ch] = 0;
        if (stepIndex[ch] > 88) stepIndex[ch] = 88;

        var diff = step >> 3;
        if (nibble & 1) diff += step >> 2;
        if (nibble & 2) diff += step >> 1;
        if (nibble & 4) diff += step;
        if (nibble & 8) diff = -diff;
        predictor[ch] += diff;
        if (predictor[ch] < -32768) predictor[ch] = -32768;
        if (predictor[ch] > 32767) predictor[ch] = 32767;
        output[frame * channels + ch] = predictor[ch];
      }
    }

    return { channels: channels, sampleRate: 0, samples: frameCount, pcm: output };
  }

  /* --------------------------------------------------------------- WAV */

  function writeWavHeader(output, dataSize, sampleRate, channels, bitsPerSample) {
    var view = new DataView(output.buffer);
    function text(offset, value) {
      for (var i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
    }
    var blockAlign = channels * bitsPerSample / 8;
    text(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    text(8, "WAVE");
    text(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    text(36, "data");
    view.setUint32(40, dataSize, true);
  }

  function wavFromPcm16Bytes(input, sampleRate, channels, frames) {
    var data = toBytes(input);
    var size = frames * channels * 2;
    var output = new Uint8Array(44 + size);
    writeWavHeader(output, size, sampleRate, channels, 16);
    output.set(data.subarray(0, size), 44);
    return output;
  }

  function wavFromPcm8Bytes(input, sampleRate, channels, frames) {
    var data = toBytes(input);
    var size = frames * channels;
    var output = new Uint8Array(44 + size);
    writeWavHeader(output, size, sampleRate, channels, 8);
    for (var i = 0; i < size; i++) output[44 + i] = data[i] + 128;
    return output;
  }

  function wavFromInt16Samples(samples, sampleRate, channels) {
    var size = samples.length * 2;
    var output = new Uint8Array(44 + size);
    writeWavHeader(output, size, sampleRate, channels, 16);
    var view = new DataView(output.buffer);
    for (var i = 0; i < samples.length; i++) {
      view.setInt16(44 + i * 2, samples[i], true);
    }
    return output;
  }

  function parseWav(input) {
    var data = toBytes(input);
    var view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (data.length < 12 || ascii(data, 0, 4) !== "RIFF" || ascii(data, 8, 4) !== "WAVE") {
      fail("Not a WAV file.");
    }
    var pos = 12;
    var fmt = null;
    var dataSize = 0;
    while (pos + 8 <= data.length) {
      var id = ascii(data, pos, 4);
      var size = view.getUint32(pos + 4, true);
      pos += 8;
      if (pos + size > data.length) break;
      if (id === "fmt " && size >= 16) {
        fmt = {
          format: view.getUint16(pos, true),
          channels: view.getUint16(pos + 2, true),
          sampleRate: view.getUint32(pos + 4, true),
          bitsPerSample: view.getUint16(pos + 14, true)
        };
      } else if (id === "data") {
        dataSize = size;
      }
      pos += size + (size % 2);
    }
    if (!fmt || !fmt.channels || !fmt.sampleRate) fail("The WAV file has no usable fmt chunk.");
    var blockAlign = fmt.channels * Math.max(1, fmt.bitsPerSample) / 8;
    var frames = blockAlign ? Math.floor(dataSize / blockAlign) : 0;
    return {
      format: fmt.format,
      channels: fmt.channels,
      sampleRate: fmt.sampleRate,
      bitsPerSample: fmt.bitsPerSample,
      dataSize: dataSize,
      frames: frames,
      duration: frames / fmt.sampleRate
    };
  }

  /* ------------------------------------------------------- Ogg Vorbis */

  function buildOggStream(packetPages, granulePositions) {
    if (!packetPages || !packetPages.length) fail("The Ogg packet sequence is empty.");
    var serial = 0x4f67676f; // "Oggo"
    var pages = [];
    var totalSize = 0;

    for (var pageIndex = 0; pageIndex < packetPages.length; pageIndex++) {
      var packets = packetPages[pageIndex];
      if (!packets || !packets.length) fail("An Ogg page in the packet sequence has no packets.");
      var lacing = [];
      var bodyParts = [];
      var bodySize = 0;
      for (var packetIndex = 0; packetIndex < packets.length; packetIndex++) {
        var packet = toBytes(packets[packetIndex]);
        var remaining = packet.length;
        while (remaining >= 255) {
          lacing.push(255);
          remaining -= 255;
        }
        lacing.push(remaining);
        bodyParts.push(packet);
        bodySize += packet.length;
      }
      if (lacing.length > 255) fail("An Ogg page needs more than 255 segments.");

      var headerSize = 27 + lacing.length;
      var page = new Uint8Array(headerSize + bodySize);
      var view = new DataView(page.buffer);
      page[0] = 0x4f; page[1] = 0x67; page[2] = 0x67; page[3] = 0x53; // OggS
      view.setUint8(4, 0);
      var headerType = 0;
      if (pageIndex === 0) headerType |= 0x02; // BOS
      if (pageIndex === packetPages.length - 1) headerType |= 0x04; // EOS
      view.setUint8(5, headerType);

      var granule = granulePositions && granulePositions[pageIndex] !== undefined
        ? granulePositions[pageIndex]
        : 0n;
      if (typeof granule !== "bigint") granule = BigInt(granule || 0);
      granule = BigInt.asUintN(64, granule);
      view.setUint32(6, Number(granule & 0xffffffffn), true);
      view.setUint32(10, Number((granule >> 32n) & 0xffffffffn), true);
      view.setUint32(14, serial, true);
      view.setUint32(18, pageIndex, true);
      view.setUint32(22, 0, true);
      view.setUint8(26, lacing.length);
      for (var l = 0; l < lacing.length; l++) view.setUint8(27 + l, lacing[l]);

      var offset = headerSize;
      for (var b = 0; b < bodyParts.length; b++) {
        page.set(bodyParts[b], offset);
        offset += bodyParts[b].length;
      }
      view.setUint32(22, oggCrc(page), true);
      pages.push(page);
      totalSize += page.length;
    }

    var output = new Uint8Array(totalSize);
    var outputOffset = 0;
    pages.forEach(function (page) {
      output.set(page, outputOffset);
      outputOffset += page.length;
    });
    return output;
  }

  function parseOggVorbis(input) {
    var bytes = toBytes(input);
    if (ascii(bytes, 0, 4) === "OggS") {
      return {
        kind: "oggvorbisstr",
        resourceType: "Raw Ogg Vorbis",
        summary: "Ogg Vorbis \u00b7 " + formatBytes(bytes.length),
        fields: [
          ["Resource", "Raw Ogg Vorbis"],
          ["Ogg data", bytes.length + " bytes (" + formatBytes(bytes.length) + ")"]
        ],
        warning: null,
        playable: { bytes: bytes, mime: "audio/ogg", extension: "ogg", label: "Ogg Vorbis" },
        raw: null
      };
    }
    if (ascii(bytes, 0, 4) !== "RSRC") {
      fail("Not a Godot .oggvorbisstr resource or an Ogg Vorbis stream.");
    }

    var resource = parseBinaryResource(bytes);
    if (resource.resourceType !== "AudioStreamOggVorbis") {
      fail("Expected an AudioStreamOggVorbis resource, found " + resource.resourceType + ".");
    }
    var properties = resource.properties;
    var sequenceRef = properties.packet_sequence;
    var sequence = sequenceRef && typeof sequenceRef === "object" && sequenceRef.internal !== undefined
      ? resource.internal[sequenceRef.internal]
      : null;
    if (!sequence || sequence.type !== "OggPacketSequence") {
      fail("The AudioStreamOggVorbis resource has no OggPacketSequence.");
    }

    var sequenceProperties = sequence.properties;
    var packetPages = sequenceProperties.packet_data;
    var granules = sequenceProperties.granule_positions || [];
    var sampleRate = sequenceProperties.sampling_rate || 44100;
    if (!Array.isArray(packetPages) || !packetPages.length) {
      fail("The Ogg packet sequence has no packet data.");
    }

    var packetCount = 0;
    packetPages.forEach(function (page) { packetCount += page.length; });
    var ogg = buildOggStream(packetPages, granules);
    var lastGranule = granules.length ? granules[granules.length - 1] : 0n;
    if (typeof lastGranule !== "bigint") lastGranule = BigInt(lastGranule || 0);
    var duration = sampleRate ? Number(lastGranule) / sampleRate : 0;

    var loop = !!properties.loop;
    var loopOffset = properties.loop_offset || 0;
    var bpm = properties.bpm || 0;
    var beatCount = properties.beat_count || 0;
    var barBeats = properties.bar_beats !== undefined ? properties.bar_beats : 4;
    var tags = properties.tags && Object.keys(properties.tags).length ? properties.tags : null;

    var fields = [
      ["Resource", resource.resourceType],
      ["Ogg packets", String(packetCount)],
      ["Ogg pages", String(packetPages.length)],
      ["Ogg data", ogg.length + " bytes (" + formatBytes(ogg.length) + ")"],
      ["Sample rate", sampleRate + " Hz"],
      ["BPM", bpm ? String(bpm) : "not set"],
      ["Beat count", beatCount ? String(beatCount) : "not set"],
      ["Bar beats", String(barBeats)],
      ["Loop", loop ? "yes" : "no"],
      ["Loop offset", loopOffset ? loopOffset + " s" : "0 s"]
    ];
    if (tags) fields.push(["Tags", JSON.stringify(tags)]);

    return {
      kind: "oggvorbisstr",
      resourceType: resource.resourceType,
      summary: resource.resourceType + " \u00b7 Ogg Vorbis \u00b7 " + sampleRate + " Hz \u00b7 " +
        formatDuration(duration),
      fields: fields,
      warning: null,
      playable: { bytes: ogg, mime: "audio/ogg", extension: "ogg", label: "Ogg Vorbis" },
      raw: null
    };
  }

  /* -------------------------------------------------------- audio tools */

  function looksLikeMp3(bytes) {
    if (bytes.length >= 3 && ascii(bytes, 0, 3) === "ID3") return true;
    return bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
  }

  function mp3Result(bytes, resourceType, properties) {
    var data = properties && properties.data instanceof Uint8Array ? properties.data : null;
    if (!data || !data.length) fail("The AudioStreamMP3 resource has no embedded MP3 data.");
    var bpm = properties ? (properties.bpm || 0) : 0;
    var beatCount = properties ? (properties.beat_count || 0) : 0;
    var barBeats = properties && properties.bar_beats !== undefined ? properties.bar_beats : 4;
    var loop = properties ? !!properties.loop : false;
    var loopOffset = properties ? (properties.loop_offset || 0) : 0;
    var fields = [
      ["Resource", resourceType],
      ["MP3 data", data.length + " bytes (" + formatBytes(data.length) + ")"],
      ["BPM", bpm ? String(bpm) : "not set"],
      ["Beat count", beatCount ? String(beatCount) : "not set"],
      ["Bar beats", String(barBeats)],
      ["Loop", loop ? "yes" : "no"],
      ["Loop offset", loopOffset ? loopOffset + " s" : "0 s"]
    ];
    return {
      kind: "mp3str",
      resourceType: resourceType,
      summary: resourceType + " \u00b7 MP3 \u00b7 " + formatBytes(data.length),
      fields: fields,
      warning: null,
      playable: { bytes: data, mime: "audio/mpeg", extension: "mp3", label: "MP3" },
      raw: null
    };
  }

  function parseMp3str(input) {
    var bytes = toBytes(input);
    if (ascii(bytes, 0, 4) === "RSRC" || ascii(bytes, 0, 4) === "RSCC") {
      var resource = parseBinaryResource(bytes);
      if (resource.resourceType !== "AudioStreamMP3") {
        fail("Expected an AudioStreamMP3 resource, found " + resource.resourceType + ".");
      }
      return mp3Result(bytes, resource.resourceType, resource.properties);
    }
    if (looksLikeMp3(bytes)) {
      return mp3Result(bytes, "Raw MP3", { data: bytes });
    }
    fail("Not a Godot .mp3str resource or an MP3 stream.");
  }

  function sampleResult(bytes, resourceType, properties) {
    var data = properties && properties.data instanceof Uint8Array ? properties.data : null;
    if (!data || !data.length) fail("The AudioStreamWAV resource has no embedded sample data.");
    var format = properties.format || 0;
    var mixRate = properties.mix_rate || 44100;
    var stereo = !!properties.stereo;
    var loopMode = properties.loop_mode || 0;
    var loopBegin = properties.loop_begin || 0;
    var loopEnd = properties.loop_end || 0;
    var tags = properties.tags && Object.keys(properties.tags).length ? properties.tags : null;

    var channels = stereo ? 2 : 1;
    var frames = 0;
    var sampleRate = mixRate;
    var wav = null;
    var warning = null;
    var formatName = SAMPLE_FORMATS[format] || ("Unknown format " + format);
    var rawExtension = "bin";
    var rawLabel = "raw PCM";

    if (format === 0) {
      frames = Math.floor(data.length / channels);
      wav = wavFromPcm8Bytes(data, sampleRate, channels, frames);
      rawExtension = "pcm8";
      rawLabel = "8-bit PCM";
    } else if (format === 1) {
      frames = Math.floor(data.length / (channels * 2));
      wav = wavFromPcm16Bytes(data, sampleRate, channels, frames);
      rawExtension = "pcm16";
      rawLabel = "16-bit PCM";
    } else if (format === 2) {
      var ima = decodeImaAdpcm(data, channels);
      frames = ima.samples;
      wav = wavFromInt16Samples(ima.pcm, sampleRate, channels);
      rawExtension = "ima";
      rawLabel = "IMA ADPCM";
      warning = "IMA ADPCM has no sample-count header here; the final frames may include encoder padding.";
    } else if (format === 3) {
      var qoa = decodeQoa(data);
      channels = qoa.channels;
      sampleRate = qoa.sampleRate;
      frames = qoa.samples;
      wav = wavFromInt16Samples(qoa.pcm, sampleRate, channels);
      rawExtension = "qoa";
      rawLabel = "QOA";
    } else {
      fail("Unsupported AudioStreamWAV format " + format + ".");
    }

    var duration = sampleRate ? frames / sampleRate : 0;
    var fields = [
      ["Resource", resourceType],
      ["Sample format", formatName],
      ["Data", data.length + " bytes (" + formatBytes(data.length) + ")"],
      ["Sample rate", sampleRate + " Hz"],
      ["Channels", channels === 2 ? "2 (stereo)" : "1 (mono)"],
      ["Frames", String(frames)],
      ["Loop mode", LOOP_MODES[loopMode] || String(loopMode)],
      ["Loop range", loopBegin + " \u2013 " + loopEnd]
    ];
    if (tags) fields.push(["Tags", JSON.stringify(tags)]);

    return {
      kind: "sample",
      resourceType: resourceType,
      summary: resourceType + " \u00b7 " + formatName + " \u00b7 " + sampleRate + " Hz \u00b7 " +
        (channels === 2 ? "stereo" : "mono") + " \u00b7 " + formatDuration(duration),
      fields: fields,
      warning: warning,
      playable: { bytes: wav, mime: "audio/wav", extension: "wav", label: "WAV" },
      raw: { bytes: data, extension: rawExtension, label: rawLabel }
    };
  }

  function parseSample(input) {
    var bytes = toBytes(input);
    if (ascii(bytes, 0, 4) === "RSRC" || ascii(bytes, 0, 4) === "RSCC") {
      var resource = parseBinaryResource(bytes);
      if (resource.resourceType !== "AudioStreamWAV") {
        fail("Expected an AudioStreamWAV resource, found " + resource.resourceType + ".");
      }
      return sampleResult(bytes, resource.resourceType, resource.properties);
    }
    if (ascii(bytes, 0, 4) === "RIFF") {
      var wav = parseWav(bytes);
      return {
        kind: "sample",
        resourceType: "Raw WAV",
        summary: "WAV \u00b7 " + wav.bitsPerSample + "-bit \u00b7 " + wav.sampleRate + " Hz \u00b7 " +
          (wav.channels === 2 ? "stereo" : "mono") + " \u00b7 " + formatDuration(wav.duration),
        fields: [
          ["Resource", "Raw WAV"],
          ["Channels", wav.channels === 2 ? "2 (stereo)" : "1 (mono)"],
          ["Sample rate", wav.sampleRate + " Hz"],
          ["Bits per sample", String(wav.bitsPerSample)],
          ["Frames", String(wav.frames)]
        ],
        warning: null,
        playable: { bytes: bytes, mime: "audio/wav", extension: "wav", label: "WAV" },
        raw: null
      };
    }
    fail("Not a Godot .sample resource or a WAV file.");
  }

  root.GodotAudio = {
    parseBinaryResource: parseBinaryResource,
    parseMp3str: parseMp3str,
    parseSample: parseSample,
    parseOggVorbis: parseOggVorbis,
    decodeQoa: decodeQoa,
    decodeImaAdpcm: decodeImaAdpcm,
    parseWav: parseWav,
    formatDuration: formatDuration
  };
})(typeof window !== "undefined" ? window : globalThis);
