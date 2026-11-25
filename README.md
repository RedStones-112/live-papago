# Live Papago

웹 서핑 중에 **제자리에서** 번역해 주는 Firefox(Android) 확장 프로그램입니다.
네이버 클라우드 플랫폼(NCP)의 Papago Translation / Image Translation API를 사용합니다.

파파고 앱처럼 번역 창을 따로 띄우지 않으므로 링크 클릭, 스크롤, 사이트 이동이 그대로 됩니다.

## 기능

| 버튼 | 동작 | 사용하는 API |
|---|---|---|
| 🌐 이 페이지 번역 | 페이지의 글자를 그 자리에서 번역문으로 교체. 스크롤로 보이는 부분만, 동적 로딩/SPA 이동도 반영 | Papago Translation (Text) |
| 📷 화면 번역 | 지금 화면을 캡처해 **1회** 전송하고, 번역문만 원문 위치에 오버레이. 오버레이는 클릭이 통과해서 페이지 조작 가능 | Papago Image Translation (Image) |

- 두 기능은 **동시에 쓰지 않습니다.** 📷를 누르면 텍스트 번역을 끄고 원문으로 복원한 뒤 캡처합니다 (이중 과금 방지).
- 기본은 **버튼을 누른 페이지/화면만** 번역합니다. 설정에서 "모든 페이지 자동 번역"을 켜면 자동으로 동작합니다 (비용↑).
- 설정 화면에서 **이번 달 사용량과 예상 금액**을 확인할 수 있습니다 (이 확장이 보낸 호출만 집계한 추정치).

## 비용

NCP Papago는 **유료**입니다. 무료 제공량은 문서에서 확인하지 못했습니다. Image Translation(Image) 기준
(2026-11 확인, VAT 별도): 호출 1회 120원 + 글자 수 1,000,000자 단위(올림) 20,000원, 월 단위 집계.
최신 요금은 [NCP 요금 안내](https://www.ncloud.com/product/aiService/papagoImageTranslation#pricing)를 확인하세요.
NCP 콘솔에서 앱별 사용 한도를 낮춰 두는 것을 권장합니다.

## 설치 (Android Firefox Nightly)

1. NCP 콘솔에서 Papago Translation 이용 신청 → APIs → Application 등록 (Text Translation, Image Translation(Image) 선택) → Client ID / Secret 확인
2. 폴더를 zip으로 묶어 `.xpi`로 만든 뒤 폰으로 옮깁니다.
   ```
   python -c "import zipfile; z=zipfile.ZipFile('live-papago.xpi','w',zipfile.ZIP_DEFLATED); [z.write(f) for f in ['manifest.json','background.js','content.js','popup.html','popup.js']]"
   ```
3. Firefox Nightly: `about:config`에서 `xpinstall.signatures.required` = `false` → 설정 → Firefox Nightly에 대하여에서 로고 5번 탭 → **Install add-on from file**
   (서명하려면 AMO에 unlisted로 올려도 됩니다.)
4. 부가 기능 → Live Papago → 설정에서 Client ID / Secret 입력

## 구조

- `manifest.json` — MV2, `browser_specific_settings`에 고유 ID
- `background.js` — API 호출, 캐시, 화면 캡처, 사용량 집계
- `content.js` — 텍스트 노드 번역, 오버레이, 버튼
- `popup.html` / `popup.js` — 설정과 사용량 (옵션 페이지로도 사용)

## 보안

- API 키는 코드에 없으며 브라우저의 `storage.local`에만 저장됩니다.
- 번역할 텍스트와 캡처 이미지는 NCP API로 전송됩니다. 민감한 화면에서는 사용하지 마세요.
- Papago Text Translation API는 Papago 저작권 표기 정책이 있습니다. 개인용이 아니라 배포한다면 확인하세요.

## 알려진 한계

- 안드로이드 Firefox의 화면 캡처 API에는 동영상 영역이 검게 찍히는 등 알려진 버그가 있습니다.
- 오버레이는 캡처 시점의 레이아웃 기준이라 이후 레이아웃이 바뀌면 어긋날 수 있습니다.
- 수동 버튼은 최상위 페이지에만 적용됩니다 (iframe 안은 자동 모드에서만).
