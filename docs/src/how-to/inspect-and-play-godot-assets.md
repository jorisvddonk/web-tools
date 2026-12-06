# Inspect and play Godot assets

These tools read Godot 4's imported resource files in the browser. They do not need a running Godot editor, and nothing is uploaded.

## Inspect a compressed texture

1. Open the [CTEX viewer](https://jorisvddonk.github.io/web-tools/ctex.html).
2. Drop one or more `.ctex` files from a Godot 4 project (for example under `.godot/imported/`), or Godot 4 `.stex` files. Both use the `GST2` container, and each file appears in its own card.
3. In a card, read the header and payload layout in **Contents**, then use the **Mip level** selector to preview a level. Click the preview or **View fullscreen** to inspect it at full size, or download the level.

Lossless and lossy texture modes embed PNG or WebP data, which is previewed directly. **VRAM Compressed** (DXT, ETC2, ASTC) and **Basis Universal** payloads are listed as metadata only, because decoding them needs a GPU block decoder or Basis transcoder. Each card still lets you download the exact bytes of every level.

## Play an MP3 stream

1. Open the [MP3STR player](https://jorisvddonk.github.io/web-tools/mp3str.html).
2. Drop one or more `.mp3str` resources from a Godot 4 project. Plain `.mp3` files also work.
3. Use the player on the card. The metadata lists the embedded MP3 size, BPM, beat count, bar beats, loop flag and loop offset.

The tool reads the binary `AudioStreamMP3` resource and hands the embedded MP3 stream to the browser's audio decoder. **Download** saves the MP3; **Copy metadata** copies the parsed values as JSON.

## Play an Ogg Vorbis stream

1. Open the [OggVorbisSTR player](https://jorisvddonk.github.io/web-tools/oggvorbisstr.html).
2. Drop one or more `.oggvorbisstr` resources from a Godot 4 project. Plain `.ogg` files also work.
3. Use the player on the card. The metadata lists the packet and page counts, sample rate, BPM, beat count, bar beats, loop flag, loop offset and tags.

The resource stores Vorbis as grouped packets rather than a complete `.ogg` file. The tool rebuilds a valid Ogg stream from those packets and plays it with the browser's audio decoder. **Download** saves the rebuilt Ogg Vorbis file.

## Play a sample

1. Open the [Sample player](https://jorisvddonk.github.io/web-tools/sample.html).
2. Drop one or more `.sample` resources from a Godot 4 project. Plain `.wav` files also work.
3. Use the player on the card. **Download** saves a WAV file; **Download raw** saves the original embedded data (PCM, IMA ADPCM or QOA).

The `AudioStreamWAV` resource may store 8-bit PCM, 16-bit PCM, IMA ADPCM or QOA. The player decodes it locally to 16-bit PCM WAV for playback. IMA ADPCM has no sample count in this container, so the final few frames can include encoder padding.

## Related

- [Reference: tools](../reference/tools.md)
- [Prepare images and colour assets](prepare-images-and-colours.md)
