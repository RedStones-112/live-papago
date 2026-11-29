# Live Translate (구 Live Papago)

웹 서핑 중에 **제자리에서** 번역해 주는 Firefox(Android) 확장 프로그램입니다.
번역은 **Microsoft Translator 무료 등급(F0, 매달 200만 자)**, 예비로 DeepL(평생 100만 자), 화면 번역의 글자 인식은 확장에 들어 있는 **Tesseract OCR**로 해서 **유료 과금이 없습니다.**

파파고 앱처럼 번역 창을 따로 띄우지 않으므로 링크 클릭, 스크롤, 사이트 이동이 그대로 됩니다.

## 기능

| 버튼 | 동작 | 사용하는 API |
|---|---|---|
| 🌐 이 페이지 번역 | 페이지의 글자를 그 자리에서 번역문으로 교체. 스크롤로 보이는 부분만, 동적 로딩/SPA 이동도 반영 | Microsoft F0 (실패 시 DeepL) |
| 📷 화면 번역 | 지금 화면을 캡처해 폰 안에서 글자 인식(OCR) → 문단별로 번역 → 원문 위치에 번역 박스 오버레이. 오버레이는 클릭이 통과해서 페이지 조작 가능 | Tesseract(내장, 무료) + Microsoft F0 |

- 두 기능은 **동시에 쓰지 않습니다.** 📷를 누르면 텍스트 번역을 끄고 원문으로 복원한 뒤 캡처합니다 (무료 한도 이중 소모 방지).
- 기본은 **버튼을 누른 페이지/화면만** 번역합니다. 설정에서 "모든 페이지 자동 번역"을 켜면 자동으로 동작합니다 (무료 한도를 빨리 씀).
- 설정 화면에서 **이번 달 Microsoft 사용량(이 확장 기준 추정)과 DeepL 평생 한도 사용량**을 확인할 수 있습니다.
- 설정에서 엔진을 "내 PC 모델"로 바꾸면 `POST {texts, source, target} → {translations}` 형식의 내 서버를 먼저 쓰고, 실패하면 Microsoft → DeepL 순서로 대체합니다 (서버는 아직 없음, 계획 단계).

## 비용

**무료.**
- **Microsoft Translator F0(기본):** 매달 2,000,000자 무료, 매달 초기화. F0 등급은 한도를 넘으면 오류(403001)만 나고 청구되지 않습니다.
  Azure 가입 시 본인 확인용 카드 등록이 필요합니다. 리소스를 **F0 가격 책정 계층**으로 만들었는지 꼭 확인하세요 (S1은 유료).
- **DeepL(예비):** 현재 무료 플랜(API Developer)은 **평생 1,000,000자**이고 초기화되지 않아서, Microsoft가 실패할 때만 씁니다.
- OCR은 폰 안에서 돌기 때문에 비용이 없습니다.

## 설치 (Android Firefox Nightly)

1. [Azure Portal](https://portal.azure.com)에서 **Translator** 리소스 만들기 → 가격 책정 계층 **Free F0** → 만든 뒤 "키 및 엔드포인트"에서 KEY 1과 위치/지역 복사
   (선택) DeepL 계정 → API 키 및 한도에서 키 복사
2. 폴더를 zip으로 묶어 `.xpi`로 만든 뒤 폰으로 옮깁니다.
   ```
   python -c "import zipfile,glob; z=zipfile.ZipFile('live-translate.xpi','w',zipfile.ZIP_DEFLATED); [z.write(f) for f in ['manifest.json','background.js','content.js','popup.html','popup.js']+glob.glob('lib/**/*.*',recursive=True)]"
   ```
3. Firefox Nightly: `about:config`에서 `xpinstall.signatures.required` = `false` → 설정 → Firefox Nightly에 대하여에서 로고 5번 탭 → **Install add-on from file**
   (서명하려면 AMO에 unlisted로 올려도 됩니다.)
4. 부가 기능 → Live Translate → 설정에서 Microsoft 키와 지역(필요하면 DeepL 키) 입력

## 구조

- `manifest.json` — MV2, `browser_specific_settings`에 고유 ID
- `background.js` — 번역 엔진(Microsoft / DeepL / 내 PC 모델, 실패 시 자동 대체), 캐시, 화면 캡처 + OCR, 사용량 집계
- `lib/` — Tesseract.js 5.1.1(워커, wasm 코어)와 언어 데이터(kor/eng/jpn/chi_sim, 4.0.0_best_int). CDN 없이 확장에 포함
- `content.js` — 텍스트 노드 번역, 오버레이, 버튼
- `popup.html` / `popup.js` — 설정과 사용량 (옵션 페이지로도 사용)

## 보안

- 번역 키는 코드에 없으며 브라우저의 `storage.local`에만 저장됩니다.
- 번역할 텍스트는 Microsoft(또는 DeepL)로 전송됩니다. 캡처 이미지는 폰 밖으로 나가지 않고, 인식된 글자만 전송됩니다. 민감한 화면에서는 사용하지 마세요.

## 알려진 한계

- 화면 번역의 OCR은 Papago 이미지 번역보다 정확도가 낮습니다(작은 글씨, 그림 위 글자). 처음 누를 때 OCR 준비에 몇 초 걸립니다.

- 안드로이드 Firefox의 화면 캡처 API에는 동영상 영역이 검게 찍히는 등 알려진 버그가 있습니다.
- 오버레이는 캡처 시점의 레이아웃 기준이라 이후 레이아웃이 바뀌면 어긋날 수 있습니다.
- 수동 버튼은 최상위 페이지에만 적용됩니다 (iframe 안은 자동 모드에서만).
