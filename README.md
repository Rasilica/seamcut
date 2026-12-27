<h1 align="center">seamcut</h1>
<p align="center">Cut and join videos in the browser while preserving compatible frames.</p>
<p align="center">
  <img alt="release v0.1.0-beta.1" src="https://img.shields.io/badge/release-v0.1.0--beta.1-087f70?style=flat-square">
  <img alt="license MIT" src="https://img.shields.io/badge/license-MIT-526378?style=flat-square">
  <img alt="language TypeScript" src="https://img.shields.io/badge/language-TypeScript-3568a5?style=flat-square">
  <img alt="target Browser" src="https://img.shields.io/badge/target-Browser-7857a2?style=flat-square">
</p>
<p align="center">
  <a href="https://rasilica.github.io/seamcut/"><img src="docs/demo.png" width="540" alt="seamcut · Cut and join videos in the browser while preserving compatible frames."></a>
</p>
<p align="center">
  <strong><a href="https://rasilica.github.io/seamcut/">Try the demo</a></strong> ·
  <a href="https://github.com/Rasilica/seamcut/releases/tag/v0.1.0-beta.1">Downloads</a> ·
  <a href="README.ko.md">한국어</a>
</p>

For apps that turn selected time ranges into a downloadable video.

```sh
npm install https://github.com/Rasilica/seamcut/releases/download/v0.1.0-beta.1/seamcut-0.1.0.tgz
```

## Usage

Cut or join H.264 and HEVC files locally in a browser. Cut points use seconds on the source video. Most MP4 files can be assembled from slices. Keep the sources available until the download finishes.

```js
import { cut, join } from 'seamcut'

const { file, copied, encoded } = await cut(video, [[1.5, 8], [12, 24]])
const result = await join([
  { file: video, from: 1, to: 4 },
  { file: other, from: 0, to: 3, blend: 0.3 }
])
```

## Features and limits

Use File or Blob objects. The result contains a Blob, the actual parts and the counts of copied and encoded pictures. Set `only: 'copy'` in the last options argument to accept shorter ranges at complete frames. Otherwise the browser needs a compatible WebCodecs encoder at non-keyframe cuts. Ten-bit HDR is limited to copying. Unsupported formats and sound edits raise an error. When using `open(video)` to inspect a source, call `input.dispose()` on the result when done.

## Structure

[`src/index.ts`](src/index.ts) · [`demo/`](demo/)

For the source checkout use Node.js 22.18 or newer, run `npm install`, `npm run build` and `npm run page`. Serve `site/` on localhost or HTTPS. The English and Korean demo previews are muted. Use `npm install https://github.com/Rasilica/seamcut/releases/download/v0.1.0-beta.1/seamcut-0.1.0.tgz` in a separate app. The `seamcut/editor` entry exposes supporting primitives for timeline and composition packages.

## License

[MIT](LICENSE) · [Third-party notices](https://rasilica.github.io/seamcut/THIRD-PARTY.txt)

Demo footage · [Tears of Steel](https://mango.blender.org/) © Blender Foundation · [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)

Optional AAC encoder · [Mediabunny 1.66.8](https://github.com/Vanilagy/mediabunny/tree/v1.66.8/packages/aac-encoder) · [FFmpeg (LGPL 2.1+)](https://github.com/FFmpeg/FFmpeg/tree/60a2818f76dcd1fee3155b1791304af104a0fc1b)
