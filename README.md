# 캘린더

구글 캘린더를 보는 개인용 아이폰 달력 앱(PWA)입니다. Safari에서 열고 **홈 화면에 추가**하면 앱처럼 전체 화면으로 열립니다.

## 구조

```
아이폰 앱 (이 저장소, GitHub Pages)
   │  연결 열쇠를 붙여 요청
   ▼
내 구글 계정의 Apps Script (backend/Code.js)
   │  내 권한으로
   ├─▶ 구글 캘린더 API (읽기·쓰기, 대한민국 휴일)
   └─▶ 매일 08:00 (한국 시간) 웹 푸시 알림 — 그날 일정이 있을 때만
```

- `index.html` 달력 앱 (화면·기능 전부 한 파일)
- `sw.js` 서비스 워커: 오프라인으로 열기, 알림 표시
- `backend/Code.js` Apps Script 연결 프로그램 (캘린더 중계, 알림 예약·발송, 웹 푸시 암호화)
- `setup/` 컴퓨터에서 Apps Script를 설치하는 안내 페이지
- `tests/` 자동 시험 (Node + Playwright)

## 비밀 값

이 저장소에는 비밀 값이 없습니다. 연결 열쇠와 알림용 VAPID 키는 처음 연결할 때 Apps Script가 직접 만들어
그 프로젝트의 스크립트 속성에만 저장하고, 연결 열쇠는 휴대폰의 앱 저장소에만 보관됩니다.

## 알림 시간

`backend/Code.js`의 `PUSH_HOUR`(기본 8)와 `TZ`(기본 Asia/Seoul)를 바꾸고 다시 배포하면 됩니다.
매시간 도는 예비 실행이 8시 알림이 빠졌을 때 대신 보냅니다(같은 날 두 번 보내지 않음).

## 시험

```
npm i http_ece@1.2.0          # 웹 푸시 복호화 기준 구현
node tests/backend.test.js    # 암호화·예약·알림 로직
node tests/sw.test.js         # 서비스 워커 알림 표시
node tests/e2e.js             # 실제 앱 + Apps Script 코드 + 가짜 구글 캘린더 (Playwright)
```
