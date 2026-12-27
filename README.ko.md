# seamcut

[English](README.md) · [베타 데모](https://rasilica.github.io/seamcut/ko/) · [다운로드](https://github.com/Rasilica/seamcut/releases/tag/v0.1.0-beta.1)

브라우저에서 H.264·HEVC 영상을 자르고 이어 붙입니다. 입력 영상의 초 단위 시각을 사용합니다. MP4는 원본 파일의 조각을 그대로 사용하는 경우가 많으므로 다운로드가 끝날 때까지 원본을 옮기지 마세요.

```js
import { cut, join } from 'seamcut'

const { file, copied, encoded } = await cut(video, [[1.5, 8], [12, 24]])
const result = await join([
  { file: video, from: 1, to: 4 },
  { file: other, from: 0, to: 3, blend: 0.3 }
])
```

File이나 Blob을 입력하면 결과 Blob, 실제로 남은 구간, 복사한 프레임과 재인코딩한 프레임 수가 돌아옵니다. 마지막 옵션에 `only: 'copy'`를 주면 완전한 프레임에 맞춰 구간이 짧아질 수 있습니다. 그 밖의 경우 키프레임 사이를 자르려면 호환되는 WebCodecs 인코더가 필요합니다. 10비트 HDR은 복사만 지원합니다. 지원하지 않는 형식과 음성 편집은 오류로 알려 줍니다. `open(video)`로 파일을 검사했다면 작업 후 결과의 `input.dispose()`를 호출하세요.

소스 폴더에서 Node.js 22.18 이상으로 `npm install`, `npm run build`, `npm run page`를 순서대로 실행하고 `site/`를 localhost 또는 HTTPS로 여세요. 한국어 페이지는 `ko/`에 있고 미리보기는 무음입니다. 다른 앱에서는 `npm install https://github.com/Rasilica/seamcut/releases/download/v0.1.0-beta.1/seamcut-0.1.0.tgz`로 설치합니다. 타임라인과 합성에 필요한 공용 함수는 `seamcut/editor`에서 제공합니다.

MIT. 페이지에 포함한 의존성은 `THIRD-PARTY.txt`에서 확인하세요.

선택적 AAC 인코더 · [Mediabunny 1.66.8](https://github.com/Vanilagy/mediabunny/tree/v1.66.8/packages/aac-encoder) · [FFmpeg (LGPL 2.1+)](https://github.com/FFmpeg/FFmpeg/tree/60a2818f76dcd1fee3155b1791304af104a0fc1b)
